/**
 * src/modules/keywords/folders-read-counters-sql.mjs
 *
 * Modular K1 + K2 + L0 Campaign Header Counter CTE Builders (`< 240 LOC`, 0 SCCs).
 * Extracted from `folders-read-sql.mjs`: computes pin counts (including folded `newborn_inbox_count`),
 * K1 + L0 `eligibleExternalDomainSql` `domain_count`, K1 + K2 `creatorIsPersonalSql` `discovered_creator_count`,
 * and Taxonomy-scoped (`ord <= 9`) `taxonomy_terms_count`.
 */

import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { RESERVED_PINTEREST_HANDLES } from '../../domain/normalizers.mjs';
import {
  canonicalExternalDomainSql,
  eligibleExternalDomainSql
} from '../../domain/pin-intelligence-domain.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorIsPersonalSql } from '../workspaces/entity-status-sql.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';

const ALL_RESERVED_CREATOR_HANDLES = Object.freeze(Array.from(RESERVED_PINTEREST_HANDLES));

export function buildFolderScopedHeaderCtesSql(sql, { wid, isSingle, fid, folderIds = null, projectId }) {
  const hasFolderIds = !isSingle && Array.isArray(folderIds) && folderIds.length > 0;
  const scopedWhereSql = isSingle
    ? sql`f_sf.id = ${fid} AND f_sf.workspace_id = ${wid}`
    : (hasFolderIds
      ? sql`f_sf.id = ANY(${folderIds}::int[]) AND f_sf.workspace_id = ${wid}`
      : sql`f_sf.project_id = ${projectId} AND f_sf.workspace_id = ${wid}`);
  const notPersonalCpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const kfiWhereSql = isSingle
    ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}`
    : (hasFolderIds ? sql`kfi.folder_id = ANY(${folderIds}::int[]) AND kfi.workspace_id = ${wid}` : sql`kfi.workspace_id = ${wid}`);
  const fciWhereSql = isSingle
    ? sql`fci.folder_id = ${fid} AND fci.workspace_id = ${wid}`
    : (hasFolderIds ? sql`fci.folder_id = ANY(${folderIds}::int[]) AND fci.workspace_id = ${wid}` : sql`fci.workspace_id = ${wid}`);
  const fpdWhereSql = isSingle
    ? sql`fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}`
    : (hasFolderIds ? sql`fpd.folder_id = ANY(${folderIds}::int[]) AND fpd.workspace_id = ${wid}` : sql`fpd.workspace_id = ${wid}`);

  return sql`
    scoped_folders AS (
      SELECT
        f_sf.id,
        COALESCE(
          CASE WHEN jsonb_typeof(f_sf.metadata) = 'object' AND jsonb_typeof(f_sf.metadata->'taxonomy_scope_include_related') = 'boolean'
            THEN (f_sf.metadata->>'taxonomy_scope_include_related')::boolean ELSE NULL END,
          CASE WHEN jsonb_typeof(ws_sf.extraction_targets) = 'object' AND jsonb_typeof(ws_sf.extraction_targets->'taxonomy_scope_include_related') = 'boolean'
            THEN (ws_sf.extraction_targets->>'taxonomy_scope_include_related')::boolean ELSE NULL END,
          TRUE
        ) AS include_related,
        CASE
          WHEN jsonb_typeof(f_sf.metadata) = 'object' AND jsonb_typeof(f_sf.metadata->'dismissed_creators') = 'array'
            THEN COALESCE((
              SELECT ARRAY_AGG(DISTINCT norm_dc)
              FROM (
                SELECT NULLIF(LOWER(TRIM(BOTH FROM REPLACE(elem_dc, '@', ''))), '') AS norm_dc
                FROM jsonb_array_elements_text(f_sf.metadata->'dismissed_creators') AS elem_dc
              ) dc_rows
              WHERE norm_dc IS NOT NULL
            ), ARRAY[]::text[])
          ELSE ARRAY[]::text[]
        END AS dismissed_creators
      FROM keyword_folders f_sf
      LEFT JOIN workspace_settings ws_sf ON ws_sf.workspace_id = f_sf.workspace_id
      WHERE ${scopedWhereSql}
    ),
    kw_counts AS (
      SELECT kfi.folder_id, COUNT(kfi.keyword_id)::int AS keyword_count
      FROM keyword_folder_items kfi JOIN scoped_folders sf ON sf.id = kfi.folder_id
      WHERE ${kfiWhereSql}
      GROUP BY kfi.folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN scoped_folders sf ON sf.id = fci.folder_id
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE ${fciWhereSql}
        AND fci.is_active = TRUE
        AND NOT COALESCE(${notPersonalCpSql}, FALSE)
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT fpd.folder_id, COUNT(fpd.id)::int AS pinned_domain_count
      FROM folder_pinned_domains fpd JOIN scoped_folders sf ON sf.id = fpd.folder_id
      WHERE ${fpdWhereSql}
      GROUP BY fpd.folder_id
    )
  `;
}

export function buildFolderPinsAndEntityCtesSql(sql, { wid, isSingle, fid, folderIds = null }) {
  const hasFolderIds = !isSingle && Array.isArray(folderIds) && folderIds.length > 0;
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    wid,
    scopedFoldersCte: 'scoped_folders',
    surface: 'all',
    includeRelated: true,
    skipKwResolution: true
  });
  const canonicalFpDomainSql = canonicalExternalDomainSql(sql, 'fp_d.clean_domain');
  const canonicalPinnedDomainSql = canonicalExternalDomainSql(sql, 'fpd.domain');
  const eligibleDomainSql = eligibleExternalDomainSql(sql, 'd.domain');
  const isPersonalHandleSql = creatorIsPersonalSql(sql, { cpAlias: 'cp_p', handleExpr: 'comb.clean_username' });
  const isPersonalFciSql = creatorIsPersonalSql(sql, { cpAlias: 'cp_fci', handleExpr: 'cp_fci.username' });
  const annSlugSql = interestSlugPgExprSql(sql, 'ann_terms.raw_tag');
  const kpSlugSql = interestSlugPgExprSql(sql, 'kp_terms.raw_term');
  const kfiScopeSql = isSingle
    ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}`
    : (hasFolderIds ? sql`kfi.folder_id = ANY(${folderIds}::int[]) AND kfi.workspace_id = ${wid}` : sql`kfi.workspace_id = ${wid}`);
  const keDirectScopeSql = isSingle
    ? sql`ke.folder_id = ${fid} AND ke.workspace_id = ${wid}`
    : (hasFolderIds ? sql`ke.folder_id = ANY(${folderIds}::int[]) AND ke.workspace_id = ${wid}` : sql`ke.workspace_id = ${wid}`);
  const fciScopeSql = isSingle
    ? sql`fci.folder_id = ${fid} AND fci.workspace_id = ${wid}`
    : (hasFolderIds ? sql`fci.folder_id = ANY(${folderIds}::int[]) AND fci.workspace_id = ${wid}` : sql`fci.workspace_id = ${wid}`);
  const fpdScopeSql = isSingle
    ? sql`fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}`
    : (hasFolderIds ? sql`fpd.folder_id = ANY(${folderIds}::int[]) AND fpd.workspace_id = ${wid}` : sql`fpd.workspace_id = ${wid}`);
  const cpgsScopeSql = isSingle
    ? sql`s.folder_id = ${fid} AND s.workspace_id = ${wid}`
    : (hasFolderIds ? sql`s.folder_id = ANY(${folderIds}::int[]) AND s.workspace_id = ${wid}` : sql`s.workspace_id = ${wid}`);
  const ctpScopeSql = isSingle
    ? sql`ct.folder_id = ${fid} AND ct.workspace_id = ${wid}`
    : (hasFolderIds ? sql`ct.folder_id = ANY(${folderIds}::int[]) AND ct.workspace_id = ${wid}` : sql`ct.workspace_id = ${wid}`);

  return sql`
    folder_pin_sources AS (
      ${membershipUnionSql}
    ),
    dedup_folder_pins AS (
      SELECT
        fps.folder_id,
        fps.pin_id,
        BOOL_OR(fps.surface_name = 'active_serp') AS has_active,
        BOOL_OR(fps.surface_name = 'displaced_vault') AS has_vault,
        BOOL_OR(fps.surface_name IN ('newborn', 'related', 'tracked')) AS has_tracked,
        BOOL_OR(fps.surface_name IN ('active_serp', 'displaced_vault', 'newborn')) AS has_taxonomy_base_surface,
        BOOL_OR(fps.surface_name <> 'related') AS has_non_related,
        BOOL_OR(fps.surface_name = 'related') AS has_related,
        BOOL_OR(fps.surface_name <> 'displaced_vault') AS has_non_vault_surface,
        MIN(COALESCE(fps.active_rank_position, fps.active_guest_rank_position, fps.displaced_rank))::int AS min_pin_rank
      FROM folder_pin_sources fps
      WHERE fps.pin_id IS NOT NULL
      GROUP BY fps.folder_id, fps.pin_id
    ),
    folder_pins AS MATERIALIZED (
      SELECT
        dfp.folder_id,
        dfp.pin_id,
        dfp.has_active AS raw_has_active,
        dfp.has_vault AS raw_has_vault,
        (${livePinSql}) AS is_live_pin,
        (dfp.has_active AND (${livePinSql})) AS has_active,
        dfp.has_tracked,
        dfp.has_non_related,
        dfp.has_non_vault_surface,
        dfp.min_pin_rank,
        (dfp.has_taxonomy_base_surface OR (dfp.has_related AND sf.include_related)) AS in_taxonomy_scope,
        (wnp_inb.pin_id IS NOT NULL) AS is_newborn_inbox,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND COALESCE(ump.is_linkless, FALSE) = FALSE
            THEN ump.clean_domain
          ELSE NULL::text
        END AS raw_clean_domain,
        ump.save_count,
        NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(NULLIF(BTRIM(ump.pinner_username), ''), NULLIF(BTRIM(ump.creator_username), ''), ''), '@', ''))), '') AS saved_creator_key,
        NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.origin_creator_username, ''), '@', ''))), '') AS origin_creator_key,
        ump.visual_annotations
      FROM dedup_folder_pins dfp
      JOIN scoped_folders sf ON sf.id = dfp.folder_id
      JOIN universal_master_pins ump ON ump.pin_id = dfp.pin_id
      LEFT JOIN workspace_newborn_pins wnp_inb
        ON wnp_inb.workspace_id = ${wid}
       AND wnp_inb.pin_id = dfp.pin_id
       AND wnp_inb.stage = 'discovered'
       AND NOT EXISTS (
         SELECT 1 FROM campaign_dismissed_pins cdp_inb
         WHERE cdp_inb.workspace_id = ${wid}
           AND cdp_inb.folder_id = dfp.folder_id
           AND cdp_inb.pin_id = dfp.pin_id
       )
    ),
    seed_counts AS (
      SELECT u.folder_id, COUNT(DISTINCT u.seed_pin_id)::int AS pin_graph_seeds_count
      FROM (
        SELECT s.folder_id, s.seed_pin_id
        FROM campaign_pin_graph_seeds s
        JOIN scoped_folders sf ON sf.id = s.folder_id
        WHERE ${cpgsScopeSql}
          AND s.seed_pin_id <> ''
        UNION ALL
        SELECT fp.folder_id, fp.pin_id AS seed_pin_id
        FROM folder_pins fp
        JOIN cluster_seeds cs ON cs.pin_id = fp.pin_id AND cs.last_crawled_at IS NOT NULL
        WHERE fp.has_non_related = TRUE
          AND fp.pin_id <> ''
        UNION ALL
        SELECT ct.folder_id, ct.pin_id AS seed_pin_id
        FROM campaign_tracked_pins ct
        JOIN scoped_folders sf ON sf.id = ct.folder_id
        JOIN cluster_seeds cs ON cs.pin_id = ct.pin_id AND cs.last_crawled_at IS NOT NULL
        WHERE ${ctpScopeSql}
          AND ct.is_active = TRUE
          AND ct.pin_id <> ''
      ) u
      GROUP BY u.folder_id
    ),
    pin_counts AS (
      SELECT folder_id,
        COUNT(*) FILTER (WHERE raw_has_active OR raw_has_vault OR has_tracked)::int AS unique_pins_count,
        COUNT(*) FILTER (WHERE has_active)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND (raw_has_vault OR raw_has_active))::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE is_newborn_inbox)::int AS newborn_inbox_count
      FROM folder_pins
      GROUP BY folder_id
    ),
    domain_counts AS (
      SELECT d.folder_id, COUNT(DISTINCT d.domain)::int AS domain_count
      FROM (
        SELECT fp_d.folder_id, ${canonicalFpDomainSql} AS domain
        FROM (
          SELECT DISTINCT fp.folder_id, fp.raw_clean_domain AS clean_domain
          FROM folder_pins fp
          WHERE fp.raw_clean_domain IS NOT NULL
          OFFSET 0
        ) fp_d
        UNION
        SELECT fpd.folder_id, ${canonicalPinnedDomainSql} AS domain
        FROM folder_pinned_domains fpd
        JOIN scoped_folders sf ON sf.id = fpd.folder_id
        WHERE ${fpdScopeSql}
          AND fpd.domain IS NOT NULL AND BTRIM(fpd.domain) <> ''
      ) d
      WHERE d.domain IS NOT NULL
        AND ${eligibleDomainSql}
      GROUP BY d.folder_id
    ),
    discovered_creator_counts AS (
      SELECT comb.folder_id, COUNT(DISTINCT comb.clean_username)::int AS discovered_creator_count
      FROM (
        SELECT pin_agg.folder_id, pin_agg.clean_username
        FROM (
          SELECT
            fp.folder_id,
            ch.clean_username,
            COUNT(DISTINCT fp.pin_id)::int AS pin_count,
            BOOL_OR(fp.has_non_vault_surface) AS has_active_pins,
            MAX(fp.save_count)::bigint AS top_pin_saves,
            MIN(fp.min_pin_rank)::int AS min_rank
          FROM folder_pins fp
          CROSS JOIN LATERAL (
            SELECT fp.saved_creator_key AS clean_username
            WHERE fp.saved_creator_key IS NOT NULL
            UNION ALL
            SELECT fp.origin_creator_key AS clean_username
            WHERE fp.origin_creator_key IS NOT NULL
              AND fp.origin_creator_key <> COALESCE(fp.saved_creator_key, '')
          ) ch
          WHERE fp.is_live_pin = TRUE
            AND ch.clean_username !~ '^(preview_|__system_)'
            AND ch.clean_username ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
            AND NOT (ch.clean_username = ANY(${ALL_RESERVED_CREATOR_HANDLES}::text[]))
          GROUP BY fp.folder_id, ch.clean_username
        ) pin_agg
        JOIN scoped_folders sf_dc ON sf_dc.id = pin_agg.folder_id
        WHERE (pin_agg.has_active_pins = TRUE OR pin_agg.pin_count >= 2 OR pin_agg.top_pin_saves >= 5 OR pin_agg.min_rank <= 50)
          AND NOT (pin_agg.clean_username = ANY(sf_dc.dismissed_creators))
        UNION
        SELECT fci.folder_id, cp_fci.username AS clean_username
        FROM folder_competitor_items fci
        JOIN scoped_folders sf ON sf.id = fci.folder_id
        JOIN competitor_profiles cp_fci ON cp_fci.id = fci.competitor_id
        WHERE ${fciScopeSql}
          AND fci.is_active = TRUE
          AND NOT COALESCE(${isPersonalFciSql}, FALSE)
          AND cp_fci.username IS NOT NULL
          AND cp_fci.username !~ '^(preview_|__system_)'
          AND cp_fci.username ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
          AND NOT (cp_fci.username = ANY(${ALL_RESERVED_CREATOR_HANDLES}::text[]))
      ) comb
      LEFT JOIN competitor_profiles cp_p
        ON cp_p.username = comb.clean_username
       AND ${workspaceOwnsCreatorSql(sql, wid, 'cp_p')}
      WHERE comb.clean_username IS NOT NULL
        AND NOT COALESCE(${isPersonalHandleSql}, FALSE)
      GROUP BY comb.folder_id
    ),
    taxonomy_term_counts AS (
      SELECT
        all_tax.folder_id,
        COUNT(DISTINCT all_tax.slug)::int AS taxonomy_terms_count
      FROM (
        SELECT ann_slugs.folder_id, ann_slugs.slug
        FROM (
          SELECT
            ann_terms.folder_id,
            ${annSlugSql} AS slug
          FROM (
            SELECT DISTINCT
              fp.folder_id,
              CASE
                WHEN jsonb_typeof(va.elem) = 'string' THEN BTRIM(va.elem #>> '{}')
                WHEN jsonb_typeof(va.elem) = 'object' THEN COALESCE(
                  CASE WHEN jsonb_typeof(va.elem->'name') = 'string' THEN NULLIF(BTRIM(va.elem->>'name'), '') ELSE NULL END,
                  CASE WHEN jsonb_typeof(va.elem->'label') = 'string' THEN NULLIF(BTRIM(va.elem->>'label'), '') ELSE NULL END,
                  CASE WHEN jsonb_typeof(va.elem->'term') = 'string' THEN NULLIF(BTRIM(va.elem->>'term'), '') ELSE NULL END
                )
                ELSE NULL
              END AS raw_tag
            FROM folder_pins fp
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(fp.visual_annotations) = 'array' THEN fp.visual_annotations ELSE '[]'::jsonb END
            ) WITH ORDINALITY AS va(elem, ord)
            WHERE fp.in_taxonomy_scope = TRUE
              AND va.ord <= 9
            OFFSET 0
          ) ann_terms
          WHERE ann_terms.raw_tag IS NOT NULL AND ann_terms.raw_tag <> ''
        ) ann_slugs
        WHERE CHAR_LENGTH(ann_slugs.slug) >= 2
        UNION ALL
        SELECT
          kp_terms.folder_id,
          NULLIF(${kpSlugSql}, '') AS slug
        FROM (
          SELECT DISTINCT raw_kp.folder_id, raw_kp.raw_term
          FROM (
            SELECT kfi.folder_id, tk.keyword AS raw_term
            FROM keyword_folder_items kfi
            JOIN scoped_folders sf ON sf.id = kfi.folder_id
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            WHERE ${kfiScopeSql}
              AND tk.keyword IS NOT NULL AND BTRIM(tk.keyword) <> ''
            UNION ALL
            SELECT ke.folder_id, ke.expanded_term AS raw_term
            FROM keyword_expansions ke
            JOIN scoped_folders sf ON sf.id = ke.folder_id
            WHERE ${keDirectScopeSql}
              AND ke.routing_status <> 'dismissed'
              AND ke.expanded_term IS NOT NULL AND BTRIM(ke.expanded_term) <> ''
            UNION ALL
            SELECT kfi.folder_id, ke.expanded_term AS raw_term
            FROM keyword_folder_items kfi
            JOIN scoped_folders sf ON sf.id = kfi.folder_id
            JOIN keyword_expansions ke
              ON ke.workspace_id = ${wid}
             AND ke.seed_keyword_id = kfi.keyword_id
            WHERE ${kfiScopeSql}
              AND ke.routing_status <> 'dismissed'
              AND ke.expanded_term IS NOT NULL AND BTRIM(ke.expanded_term) <> ''
          ) raw_kp
          OFFSET 0
        ) kp_terms
      ) all_tax
      WHERE all_tax.slug IS NOT NULL AND all_tax.slug <> ''
      GROUP BY all_tax.folder_id
    ),
    combined_summary AS (
      SELECT
        sf.id AS folder_id,
        COALESCE(pc.unique_pins_count, 0)::int AS unique_pins_count,
        COALESCE(pc.active_pins_count, 0)::int AS active_pins_count,
        COALESCE(pc.vault_pins_count, 0)::int AS vault_pins_count,
        COALESCE(pc.newborn_inbox_count, 0)::int AS newborn_inbox_count,
        COALESCE(dc.domain_count, 0)::int AS domain_count,
        COALESCE(dcc.discovered_creator_count, 0)::int AS discovered_creator_count,
        COALESCE(ttc.taxonomy_terms_count, 0)::int AS taxonomy_terms_count
      FROM scoped_folders sf
      LEFT JOIN pin_counts pc ON pc.folder_id = sf.id
      LEFT JOIN domain_counts dc ON dc.folder_id = sf.id
      LEFT JOIN discovered_creator_counts dcc ON dcc.folder_id = sf.id
      LEFT JOIN taxonomy_term_counts ttc ON ttc.folder_id = sf.id
    )
  `;
}
