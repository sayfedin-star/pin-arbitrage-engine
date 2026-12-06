/**
 * src/modules/keywords/serp-dossier-list.mjs
 *
 * Workspace-scoped Keyword List & Summary Wire Sanitization (`< 220 LOC`).
 * Extracted from `serp-dossier-service.mjs` to enforce `< 485 LOC` module bounds.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { sanitizePopularPinsList } from './trends-popular-pins.mjs';
import { sanitizeKeywordWireUrl, sanitizeKeywordMetadataUrls } from './displaced-and-tombstones.mjs';

export function sanitizeKeywordSummaryRow(kw) {
  if (!kw || typeof kw !== 'object') return kw;
  const already = isWireDecoded(kw);
  const out = {
    ...kw,
    ...(kw.keyword != null ? { keyword: decodeWireTextOnce(kw.keyword, already) } : {}),
    ...(kw.category != null ? { category: decodeWireTextOnce(kw.category, already) } : {}),
    top_pin_title: kw.top_pin_title != null ? decodeWireTextOnce(kw.top_pin_title, already) : kw.top_pin_title,
    top_pin_image: kw.top_pin_image ? (sanitizeKeywordWireUrl(toSafePrimitiveString(kw.top_pin_image)) || '') : kw.top_pin_image
  };
  if (kw.metadata !== undefined && kw.metadata !== null) {
    out.metadata = sanitizeKeywordMetadataUrls(kw.metadata);
  }
  if (Array.isArray(kw.popular_pins)) {
    out.popular_pins = sanitizePopularPinsList(kw.popular_pins);
  }
  if (Array.isArray(kw.tags)) {
    const tagsDecoded = already || isWireDecoded(kw.tags);
    out.tags = markWireDecoded(kw.tags.map((t) => (typeof t === 'string' ? decodeWireTextOnce(t, tagsDecoded) : t)));
  }
  if (Array.isArray(kw.folders)) {
    out.folders = kw.folders.map((f) => (f && typeof f === 'object'
      ? { ...f, name: f.name != null ? decodeWireTextOnce(f.name, already || isWireDecoded(f)) : f.name }
      : f));
  }
  return markWireDecoded(out);
}

export async function listKeywords(sql, { search = '', limit = 1000, offset = 0, folderId = null, workspaceId = null } = {}) {
  const lim = Math.max(1, Math.min(Number.isNaN(Number(limit)) ? 1000 : Number(limit), 1000));
  const off = Math.max(0, Number.isNaN(Number(offset)) ? 0 : Number(offset));
  const fId = (folderId !== null && folderId !== undefined && !Number.isNaN(Number(folderId))) ? Number(folderId) : null;
  const parsedWs = (workspaceId !== null && workspaceId !== undefined && workspaceId !== '') ? Number(workspaceId) : null;
  let effectiveWid = (parsedWs !== null && Number.isSafeInteger(parsedWs) && parsedWs > 0) ? parsedWs : null;
  const pattern = search ? `%${escapeSqlWildcards(search.toLowerCase().trim())}%` : null;

  if (effectiveWid === null && fId !== null) {
    const [folderRow] = await sql`
      SELECT workspace_id::int AS workspace_id
      FROM keyword_folders
      WHERE id = ${fId}
      LIMIT 1;
    `;
    if (!folderRow?.workspace_id) return [];
    effectiveWid = Number(folderRow.workspace_id);
  }

  const rows = effectiveWid !== null
    ? await sql`
        WITH paged_keywords AS (
          SELECT tk.id, tk.keyword, tk.category, tk.interest_id, tk.search_volume, tk.seo_breadcrumbs, tk.taxonomy_checked_at, tk.metadata AS tk_metadata, tk.created_at, tk.updated_at AS tk_updated_at, tk.canonical_keyword
          FROM tracked_keywords tk
          WHERE (${pattern}::text IS NULL OR LOWER(tk.keyword) LIKE ${pattern} ESCAPE '\\')
            AND (
              EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi_ws
                JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
                WHERE kfi_ws.keyword_id = tk.id
                  AND kfi_ws.workspace_id = ${effectiveWid}
                  AND kf_ws.workspace_id = ${effectiveWid}
                  AND (${fId}::int IS NULL OR kfi_ws.folder_id = ${fId}::int)
              )
              OR (${fId}::int IS NULL AND EXISTS (
                SELECT 1 FROM workspace_keywords wk_ws
                WHERE wk_ws.keyword_id = tk.id
                  AND wk_ws.workspace_id = ${effectiveWid}
              ))
            )
          ORDER BY tk.created_at DESC
          LIMIT ${lim} OFFSET ${off}
        ),
        pin_counts AS (
          SELECT ksp.keyword_id, COUNT(*)::int AS cnt
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${effectiveWid}
            AND ksp.keyword_id IN (SELECT id FROM paged_keywords)
            AND ksp.is_displaced = FALSE
            AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${effectiveWid}
                AND kip.keyword_id = ksp.keyword_id
                AND kip.pin_id = ksp.pin_id
            )
          GROUP BY ksp.keyword_id
        ),
        displaced_pin_counts AS (
          SELECT ksp.keyword_id, COUNT(*)::int AS cnt
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${effectiveWid}
            AND ksp.keyword_id IN (SELECT id FROM paged_keywords)
            AND ksp.is_displaced = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${effectiveWid}
                AND kip.keyword_id = ksp.keyword_id
                AND kip.pin_id = ksp.pin_id
            )
          GROUP BY ksp.keyword_id
        ),
        folder_map AS (
          SELECT
            kfi.keyword_id,
            json_agg(json_build_object('id', f.id, 'name', f.name, 'color', f.color)) AS folders
          FROM keyword_folder_items kfi
          JOIN keyword_folders f ON f.id = kfi.folder_id
          WHERE kfi.keyword_id IN (SELECT id FROM paged_keywords)
            AND kfi.workspace_id = ${effectiveWid}
            AND f.workspace_id = ${effectiveWid}
          GROUP BY kfi.keyword_id
        )
        SELECT
          pk.id, pk.keyword, pk.category,
          pk.interest_id, pk.search_volume, pk.seo_breadcrumbs, pk.taxonomy_checked_at,
          COALESCE(cfg.top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
          24::int AS refresh_interval_hours,
          wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.last_crawl_status,
          wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
          COALESCE(cfg.is_active, wk.is_active, TRUE) AS is_active,
          '[]'::jsonb AS tags,
          (COALESCE(wk.metadata, pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata,
          pk.created_at,
          COALESCE(wk.updated_at, pk.tk_updated_at) AS updated_at,
          GREATEST(1, CEIL(COALESCE(cfg.top_n, ws.default_serp_top_n, 25) / 25.0))::int AS crawl_pages_limit,
          'full_catalog'::text AS inspection_mode,
          pk.canonical_keyword,
          COALESCE(pc.cnt, 0)::int AS active_pins_count,
          COALESCE(dpc.cnt, 0)::int AS displaced_pins_count,
          COALESCE(pc.cnt, 0)::int AS snapshots_count,
          (COALESCE(pc.cnt, 0) + COALESCE(dpc.cnt, 0))::int AS total_pins_count,
          COALESCE(fm.folders, '[]'::json) AS folders
        FROM paged_keywords pk
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${effectiveWid} AND wk.keyword_id = pk.id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ${effectiveWid}
        LEFT JOIN LATERAL (
          SELECT MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n, BOOL_OR(kfi_q.is_active) AS is_active
          FROM keyword_folder_items kfi_q
          JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
          WHERE kfi_q.keyword_id = pk.id
            AND kfi_q.workspace_id = ${effectiveWid}
            AND kf_q.workspace_id = ${effectiveWid}
        ) cfg ON TRUE
        LEFT JOIN pin_counts pc ON pc.keyword_id = pk.id
        LEFT JOIN displaced_pin_counts dpc ON dpc.keyword_id = pk.id
        LEFT JOIN folder_map fm ON fm.keyword_id = pk.id
        ORDER BY pk.created_at DESC;
      `
    : await sql`
        WITH paged_keywords AS (
          SELECT tk.id, tk.keyword, tk.category, tk.interest_id, tk.search_volume, tk.seo_breadcrumbs, tk.taxonomy_checked_at, tk.metadata AS tk_metadata, tk.created_at, tk.updated_at AS tk_updated_at, tk.canonical_keyword
          FROM tracked_keywords tk
          WHERE (${pattern}::text IS NULL OR LOWER(tk.keyword) LIKE ${pattern} ESCAPE '\\')
          ORDER BY tk.created_at DESC
          LIMIT ${lim} OFFSET ${off}
        ),
        pin_counts AS (
          SELECT ksp.keyword_id, COUNT(DISTINCT ksp.pin_id)::int AS cnt
          FROM keyword_serp_positions ksp
          WHERE ksp.keyword_id IN (SELECT id FROM paged_keywords)
            AND ksp.is_displaced = FALSE
            AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ksp.workspace_id
                AND kip.keyword_id = ksp.keyword_id
                AND kip.pin_id = ksp.pin_id
            )
          GROUP BY ksp.keyword_id
        ),
        displaced_pin_counts AS (
          SELECT ksp.keyword_id, COUNT(DISTINCT ksp.pin_id)::int AS cnt
          FROM keyword_serp_positions ksp
          WHERE ksp.keyword_id IN (SELECT id FROM paged_keywords)
            AND ksp.is_displaced = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ksp.workspace_id
                AND kip.keyword_id = ksp.keyword_id
                AND kip.pin_id = ksp.pin_id
            )
          GROUP BY ksp.keyword_id
        ),
        folder_map AS (
          SELECT
            kfi.keyword_id,
            json_agg(json_build_object('id', f.id, 'name', f.name, 'color', f.color)) AS folders
          FROM keyword_folder_items kfi
          JOIN keyword_folders f ON f.id = kfi.folder_id
          WHERE kfi.keyword_id IN (SELECT id FROM paged_keywords)
          GROUP BY kfi.keyword_id
        )
        SELECT
          pk.id, pk.keyword, pk.category,
          COALESCE(cfg.top_n, 25)::int AS target_pin_count,
          24::int AS refresh_interval_hours,
          wk_agg.last_crawled_at, wk_agg.top_pin_id, wk_agg.top_pin_title, wk_agg.top_pin_image,
          COALESCE(cfg.is_active, wk_agg.is_active, TRUE) AS is_active,
          '[]'::jsonb AS tags,
          (COALESCE(pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata,
          pk.created_at,
          COALESCE(wk_agg.updated_at, pk.tk_updated_at) AS updated_at,
          GREATEST(1, CEIL(COALESCE(cfg.top_n, 25) / 25.0))::int AS crawl_pages_limit,
          'full_catalog'::text AS inspection_mode,
          pk.canonical_keyword,
          COALESCE(pc.cnt, 0)::int AS active_pins_count,
          COALESCE(dpc.cnt, 0)::int AS displaced_pins_count,
          COALESCE(pc.cnt, 0)::int AS snapshots_count,
          (COALESCE(pc.cnt, 0) + COALESCE(dpc.cnt, 0))::int AS total_pins_count,
          COALESCE(fm.folders, '[]'::json) AS folders
        FROM paged_keywords pk
        LEFT JOIN LATERAL (
          SELECT
            MAX(wk.last_crawled_at) AS last_crawled_at,
            MAX(wk.updated_at) AS updated_at,
            BOOL_OR(wk.is_active) AS is_active,
            (ARRAY_AGG(wk.top_pin_id ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_id,
            (ARRAY_AGG(wk.top_pin_title ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_title,
            (ARRAY_AGG(wk.top_pin_image ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_image
          FROM workspace_keywords wk
          WHERE wk.keyword_id = pk.id
        ) wk_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n, BOOL_OR(kfi_q.is_active) AS is_active
          FROM keyword_folder_items kfi_q
          JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
          WHERE kfi_q.keyword_id = pk.id
        ) cfg ON TRUE
        LEFT JOIN pin_counts pc ON pc.keyword_id = pk.id
        LEFT JOIN displaced_pin_counts dpc ON dpc.keyword_id = pk.id
        LEFT JOIN folder_map fm ON fm.keyword_id = pk.id
        ORDER BY pk.created_at DESC;
      `;
  return (rows || []).map(sanitizeKeywordSummaryRow);
}
