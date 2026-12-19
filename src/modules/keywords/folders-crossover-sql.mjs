/**
 * src/modules/keywords/folders-crossover-sql.mjs
 *
 * Extracted workspace-scoped SQL leaf for Campaign Crossover Matrix (Layer L4, < 240 LOC).
 * Uses Kernel 1 (`campaign-scope-sql.mjs`) for 5-surface Campaign Pin Membership,
 * `campaign_dismissed_pins` exclusion (with Active Top-N SERP auto-resurrection),
 * Global Repin Liberation (`0` `is_repin` filter), `PROMOTED_CREATIVE_KEY_SQL` 1-to-1 parity,
 * and Kernel 2 (`liveMasterPinPredicateSql`) for `ump.pin_status = 'live'`.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { creatorIsPersonalSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildCampaignPinMembershipUnionSql,
  promotedCreativeKeySql
} from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { buildCampaignUnifiedSeedCountsCteSql } from '../workspaces/seed-ownership-sql.mjs';

export { queryAnchoredPinWindowMetrics } from './folders-crossover-window-sql.mjs';

export async function queryAggregatedFolderPins(sql, fid, wid, { includeRelated = true } = {}) {
  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    fid,
    wid,
    surface: 'all',
    includeRelated
  });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'combined_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'cp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH membership_union AS MATERIALIZED (
      ${membershipUnionSql}
    ),
    folder_positions AS (
      SELECT
        mu.pin_id,
        mu.kw_id AS keyword_id,
        tk.keyword AS keyword_text,
        CASE WHEN mu.surface_name = 'active_serp' THEN mu.active_rank_position ELSE NULL::int END AS rank_position,
        CASE WHEN mu.surface_name = 'active_serp' THEN mu.active_guest_rank_position ELSE NULL::int END AS guest_rank_position,
        COALESCE(mu.displaced_rank, NULLIF(c.last_known_rank, 0)) AS last_known_rank,
        COALESCE(mu.displaced_guest_rank, NULLIF(c.last_known_guest_rank, 0)) AS last_known_guest_rank,
        COALESCE(mu.auth_last_seen_at, c.auth_last_seen_at) AS auth_last_seen_at,
        COALESCE(mu.guest_last_seen_at, c.guest_last_seen_at) AS guest_last_seen_at,
        c.serp_presence,
        (mu.surface_name = 'displaced_vault') AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        mu.anchor_ts AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM membership_union mu
      JOIN tracked_keywords tk ON tk.id = mu.kw_id
      LEFT JOIN keyword_serp_positions c
        ON c.workspace_id = ${wid} AND c.keyword_id = mu.kw_id AND c.pin_id = mu.pin_id
      LEFT JOIN keyword_folder_items i
        ON i.folder_id = ${fid} AND i.workspace_id = ${wid} AND i.keyword_id = mu.kw_id
      WHERE mu.surface_name IN ('active_serp', 'displaced_vault')
        AND mu.kw_id IS NOT NULL
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'guest_rank_position', fp.guest_rank_position,
            'last_known_rank', fp.last_known_rank,
            'last_known_guest_rank', fp.last_known_guest_rank,
            'auth_last_seen_at', fp.auth_last_seen_at,
            'guest_last_seen_at', fp.guest_last_seen_at,
            'serp_presence', fp.serp_presence,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC,
            fp.rank_position ASC NULLS LAST,
            fp.guest_rank_position ASC NULLS LAST,
            fp.last_known_rank ASC NULLS LAST,
            fp.last_known_guest_rank ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    ),
    surface_agg AS (
      SELECT
        mu.pin_id,
        ARRAY_AGG(DISTINCT mu.surface_name ORDER BY mu.surface_name) AS surfaces,
        BOOL_OR(mu.surface_name IN ('newborn', 'related', 'tracked')) AS is_tracked_pin,
        COALESCE(
          ARRAY_AGG(DISTINCT mu.source_type ORDER BY mu.source_type)
            FILTER (WHERE mu.surface_name IN ('newborn', 'related', 'tracked') AND mu.source_type IS NOT NULL),
          ARRAY[]::text[]
        ) AS tracked_sources,
        BOOL_OR(mu.surface_name = 'newborn') AS is_newborn_tracked,
        MAX(mu.seed_query) FILTER (WHERE mu.surface_name = 'newborn') AS newborn_seed_query,
        NULL::text AS creator_source_ref,
        MAX(mu.source_ref) FILTER (WHERE mu.surface_name = 'related') AS related_source_ref,
        MIN(mu.anchor_ts) AS min_anchor_ts,
        MIN(mu.anchor_ts) FILTER (WHERE mu.surface_name IN ('newborn', 'related', 'tracked')) AS tracked_added_at
      FROM membership_union mu
      WHERE mu.pin_id IS NOT NULL
      GROUP BY mu.pin_id
    ),
    combined_pins AS (
      SELECT
        sa.pin_id,
        sa.surfaces,
        COALESCE(pa.has_active_rank, FALSE) AS has_active_rank,
        COALESCE(pa.has_vault_rank, FALSE) AS has_vault_rank,
        LEAST(pa.pin_first_seen_at, sa.min_anchor_ts) AS pin_first_seen_at,
        (LEAST(pa.pin_first_seen_at, sa.min_anchor_ts) AT TIME ZONE 'UTC')::date AS ws_anchor_date,
        COALESCE(pa.folder_added_at, sa.tracked_added_at, sa.min_anchor_ts) AS folder_added_at,
        COALESCE(pa.crawled_at, sa.tracked_added_at, sa.min_anchor_ts) AS crawled_at,
        COALESCE(pa.snapshot_date, sa.tracked_added_at, sa.min_anchor_ts) AS snapshot_date,
        COALESCE(pa.rankings, '[]'::jsonb) AS rankings,
        sa.is_tracked_pin,
        sa.tracked_sources,
        sa.is_newborn_tracked,
        sa.newborn_seed_query,
        sa.creator_source_ref,
        sa.related_source_ref
      FROM surface_agg sa
      LEFT JOIN pin_agg pa ON pa.pin_id = sa.pin_id
    ),
    ${anchorsCteSql}
    SELECT
      cp.pin_id, cp.surfaces, cp.has_active_rank, cp.has_vault_rank, cp.pin_first_seen_at,
      COALESCE(pa.anchor_date, cp.ws_anchor_date) AS ws_anchor_date,
      cp.folder_added_at, cp.crawled_at, cp.snapshot_date, cp.rankings,
      cp.is_tracked_pin, cp.tracked_sources, cp.is_newborn_tracked,
      cp.newborn_seed_query, cp.creator_source_ref, cp.related_source_ref,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.image_signature, ump.is_repin, ump.pin_status, ump.deleted_at,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method, ump.save_count, ump.repin_count, ump.comment_count,
      ump.first_discovered_at, ump.is_video, ump.is_carousel, ump.is_product, ump.is_linkless,
      ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h, ws_vel.delta_repins_24h,
      ws_vel.is_day1_blocked,
      (NOT ${livePinSql}) AS is_deleted,
      CASE
        WHEN ump.pin_status IS NOT NULL AND ump.pin_status <> 'live' THEN ump.pin_status
        WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status'
        ELSE NULL
      END AS deleted_status,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM combined_pins cp
    JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = cp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, cp.ws_anchor_date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;
}

/**
 * Lightweight single-query campaign header auxiliary counters (unified Pin Graph Seeds count,
 * Promoted Ads deduplicated creative count, linked alive creators count, pinned domains count).
 */
export async function queryFolderOverviewAuxCounts(sql, fid, wid) {
  const seedCountsCteSql = buildCampaignUnifiedSeedCountsCteSql(sql, wid, {
    foldersCteName: 'scoped_folders',
    cteName: 'seed_counts'
  });
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const rows = await sql`
    WITH scoped_folders AS (
      SELECT ${fid}::int AS id
    ),
    ${seedCountsCteSql}
    SELECT
      COALESCE((SELECT sc.pin_graph_seeds_count FROM seed_counts sc WHERE sc.folder_id = ${fid} LIMIT 1), 0)::int AS pin_graph_seeds_count,
      COALESCE((
        SELECT COUNT(DISTINCT ${creativeKeySql})::int
        FROM keyword_folder_items kfi
        JOIN keyword_serp_promoted_pins kspp
          ON kspp.workspace_id = kfi.workspace_id
         AND kspp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      ), 0)::int AS promoted_ads_count,
      COALESCE((
        SELECT COUNT(fpd.id)::int
        FROM folder_pinned_domains fpd
        WHERE fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}
      ), 0)::int AS pinned_domain_count,
      COALESCE((
        SELECT COUNT(fci.competitor_id)::int
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
          AND fci.is_active = TRUE
          AND NOT COALESCE(${creatorIsPersonalSql(sql, { cpAlias: 'cp' })}, FALSE)
      ), 0)::int AS creator_count;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  return {
    pin_graph_seeds_count: Number(row?.pin_graph_seeds_count || 0),
    promoted_ads_count: Number(row?.promoted_ads_count || 0),
    pinned_domain_count: Number(row?.pinned_domain_count || 0),
    creator_count: Number(row?.creator_count || 0)
  };
}
