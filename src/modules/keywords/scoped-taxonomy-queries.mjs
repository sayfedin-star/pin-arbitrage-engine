/**
 * src/modules/keywords/scoped-taxonomy-queries.mjs
 *
 * Extracted Layer-L3 Scoped Taxonomy SQL CTE & Column Fragment Builders (`< 110 LOC`, 0 SCCs)
 * consumed by `src/modules/keywords/scoped-taxonomy-sql.mjs`.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  buildSurfacePinsUnionSql,
  buildKeywordSurfacePinsUnionSql
} from './campaign-taxonomy-surface-sql.mjs';
import { buildHasRawAnnotationsPredicateSql } from './taxonomy-sql-shared.mjs';

export function buildScopeSurfaceFilterSql(sql, effSurface) {
  if (effSurface === 'active_serp') return sql`cp.in_active_serp`;
  if (effSurface === 'displaced_vault') return sql`cp.in_displaced_vault`;
  if (effSurface === 'newborn') return sql`cp.in_newborn`;
  if (effSurface === 'related') return sql`cp.in_related`;
  return sql`(cp.in_active_serp OR cp.in_displaced_vault OR cp.in_newborn OR cp.in_related)`;
}

export function buildUnionForScope(sql, opts, surfaceOverride = 'all') {
  if (opts.scope === 'keyword') {
    return buildKeywordSurfacePinsUnionSql(sql, {
      kid: opts.kid, wid: opts.wid, lowerKeyword: opts.lowerKeyword,
      linkedQueries: opts.linkedQueries || [], surface: surfaceOverride, includeRelated: opts.includeRelated !== false
    });
  }
  return buildSurfacePinsUnionSql(sql, {
    fid: opts.fid, wid: opts.wid, surface: surfaceOverride, includeRelated: opts.includeRelated !== false
  });
}

export function buildClassifiedPinsCtesSql(sql, { unionSql, includeKwIds = true }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const hasAnnSql = buildHasRawAnnotationsPredicateSql(sql, 'ump.visual_annotations');
  const kwSelect = includeKwIds ? sql`ARRAY_AGG(DISTINCT ru.kw_id) FILTER (WHERE ru.kw_id IS NOT NULL) AS kw_ids,` : sql``;
  const kwPass = includeKwIds ? sql`pr.kw_ids,` : sql``;
  const isTombExpr = sql`(ump.pin_id IS NOT NULL AND NOT ${livePinSql})`;
  return sql`
    raw_union AS (${unionSql}),
    pin_raw AS (
      SELECT ru.pin_id, MIN(ru.anchor_ts) AS anchor_ts, ${kwSelect}
             BOOL_OR(ru.surface_name = 'active_serp') AS raw_in_active_serp,
             BOOL_OR(ru.surface_name = 'displaced_vault') AS raw_in_displaced_vault,
             BOOL_OR(ru.surface_name = 'newborn') AS raw_in_newborn,
             BOOL_OR(ru.surface_name = 'related') AS raw_in_related,
             MIN(ru.active_rank_position) AS raw_auth_rank,
             MIN(ru.active_guest_rank_position) AS raw_guest_rank,
             MIN(ru.displaced_rank) AS raw_displaced_rank,
             MIN(ru.displaced_guest_rank) AS raw_displaced_guest_rank,
             MAX(ru.auth_last_seen_at) AS auth_last_seen_at,
             MAX(ru.guest_last_seen_at) AS guest_last_seen_at
      FROM raw_union ru WHERE ru.pin_id IS NOT NULL GROUP BY ru.pin_id
    ),
    classified_pins AS MATERIALIZED (
      SELECT pr.pin_id, pr.anchor_ts, ${kwPass}
             ${isTombExpr} AS is_tombstoned,
             ${hasAnnSql} AS has_annotations,
             (pr.raw_in_active_serp AND NOT ${isTombExpr}) AS in_active_serp,
             ((pr.raw_in_displaced_vault AND NOT pr.raw_in_active_serp) OR ((pr.raw_in_displaced_vault OR pr.raw_in_active_serp) AND ${isTombExpr})) AS in_displaced_vault,
             pr.raw_in_newborn AS in_newborn,
             pr.raw_in_related AS in_related,
             pr.raw_auth_rank, pr.raw_guest_rank, pr.raw_displaced_rank, pr.raw_displaced_guest_rank,
             pr.auth_last_seen_at, pr.guest_last_seen_at
      FROM pin_raw pr
      LEFT JOIN universal_master_pins ump ON ump.pin_id = pr.pin_id
      WHERE (NOT ${isTombExpr} OR ${hasAnnSql})
    )
  `;
}

export function buildSurfacesArrayExprSql(sql) {
  return sql`ARRAY_REMOVE(ARRAY[
    CASE WHEN cp.in_active_serp THEN 'active_serp'::text ELSE NULL END,
    CASE WHEN cp.in_displaced_vault THEN 'displaced_vault'::text ELSE NULL END,
    CASE WHEN cp.in_newborn THEN 'newborn'::text ELSE NULL END,
    CASE WHEN cp.in_related THEN 'related'::text ELSE NULL END
  ], NULL)`;
}

export function buildScopedPinUmpFieldsSql(sql, velExprSql) {
  return sql`
    COALESCE(ump.title, cgn_fb.title) AS title, COALESCE(ump.image_url, cgn_fb.image_url) AS image_url,
    COALESCE(ump.clean_domain, cgn_fb.domain, '') AS domain,
    COALESCE(ump.destination_url, cgn_fb.destination_url) AS destination_url,
    COALESCE(ump.save_count, cgn_fb.saves) AS save_count,
    COALESCE(ump.repin_count, cgn_fb.repins) AS repin_count,
    COALESCE(ump.created_at_pinterest, cgn_fb.pin_created_at) AS created_at_pinterest,
    ump.last_scraped_at, ump.updated_at,
    COALESCE(ump.creator_username, cgn_fb.creator_username) AS creator_username,
    COALESCE(ump.is_video, cgn_fb.is_video, FALSE) AS is_video,
    COALESCE(ump.is_product, cgn_fb.is_product, FALSE) AS is_product,
    ump.creation_method,
    NULLIF(LOWER(BTRIM(ump.image_signature)), '') AS image_signature,
    CASE WHEN sp.is_tombstoned THEN NULL::double precision ELSE ${velExprSql} END AS daily_save_velocity,
    CASE WHEN sp.is_tombstoned THEN FALSE ELSE COALESCE(ws_vel.is_day1_blocked, FALSE) END AS is_day1_blocked,
    CASE WHEN sp.is_tombstoned THEN LOWER(BTRIM(COALESCE(NULLIF(ump.pin_status, 'live'), NULLIF(ump.metadata->>'deleted_status', ''), NULLIF(ump.metadata->>'status', ''), 'archived_404'))) ELSE NULL::text END AS deleted_status,
    CASE WHEN sp.is_tombstoned THEN NULLIF(BTRIM(COALESCE(ump.metadata->>'deleted_at', '')), '') ELSE NULL::text END AS deleted_at,
    COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations`;
}
