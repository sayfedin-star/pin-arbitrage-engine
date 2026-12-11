/**
 * src/modules/creators/tracked-pins-repo-sql.mjs
 *
 * Extracted Layer-3 read query helper for `public.workspace_creator_tracked_pins` (`< 160 LOC`).
 * Keeps `tracked-pins-repo.mjs` well under the `< 450 LOC` modular bound while anchoring
 * tracked creator pins strictly via `workspace-velocity-sql.mjs` (with campaign `full_sweep`
 * enabled for Creator-scoped views and both-endpoint `10,000,001` ceiling suppression).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

const PINTEREST_CEILING_VALUE = 10000001;

const sanitizeTrackedImageUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: false }) || null;
const sanitizeTrackedDestUrl = (raw) => {
  const s = toSafePrimitiveString(raw).trim();
  return (s.startsWith('/') && !s.startsWith('//')) ? null : (sanitizeDestinationUrl(s) || null);
};

const resolveWorkspaceId = (raw) => parseStrictPositiveInt(raw) ?? 1;
const resolveOptionalPositiveInt = (raw) => parseStrictPositiveInt(raw);

/**
 * Lists active tracked creator pins for a workspace (and optional competitor) with decoded metadata.
 */
export async function listCreatorTrackedPins(
  sql,
  { workspaceId = 1, competitorId = null, sourceFolderId = null, limit = 100, offset = 0 } = {}
) {
  if (!sql) throw new Error('Database client (sql) is required.');
  const wid = resolveWorkspaceId(workspaceId);
  const cid = resolveOptionalPositiveInt(competitorId);
  const fid = resolveOptionalPositiveInt(sourceFolderId);
  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, Math.floor(parsedLimit))) : 100;
  const parsedOffset = Number(offset);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'tracked_scope',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    includeCampaignFullSweepCreators: true
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const [countRows, rows] = await Promise.all([
    sql`
      SELECT COUNT(*)::int AS total
      FROM public.workspace_creator_tracked_pins
      WHERE workspace_id = ${wid}
        AND (${cid}::int IS NULL OR competitor_id = ${cid})
        AND (${fid}::int IS NULL OR source_folder_id = ${fid})
        AND is_active = TRUE
    `,
    sql`
      WITH tracked_scope AS MATERIALIZED (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at
        FROM public.workspace_creator_tracked_pins t
        WHERE t.workspace_id = ${wid}
          AND (${cid}::int IS NULL OR t.competitor_id = ${cid})
          AND (${fid}::int IS NULL OR t.source_folder_id = ${fid})
          AND t.is_active = TRUE
      ),
      ${anchorsCteSql},
      paged_tracked AS (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at,
          pa.anchor_date,
          cp.username, cp.display_name AS creator_display_name,
          ump.title, ump.description, ump.image_url, ump.destination_url,
          ump.domain, ump.clean_domain, ump.is_linkless, ump.board_id, ump.board_name,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
          ws_vel.daily_save_velocity AS daily_save_velocity,
          ws_vel.delta_saves_24h AS delta_saves_24h,
          ws_vel.delta_repins_24h AS delta_repins_24h,
          ump.gains_7d AS raw_gains_7d,
          ump.created_at_pinterest, ump.last_scraped_at,
          ump.is_hydrated, ump.is_video, ump.is_product
        FROM tracked_scope t
        JOIN public.competitor_profiles cp ON cp.id = t.competitor_id
        JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = t.pin_id
        ${velocityLateralSql}
        ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, t.enrolled_at DESC, t.pin_id ASC
        LIMIT ${safeLimit}
        OFFSET ${safeOffset}
      )
      SELECT
        pt.workspace_id, pt.competitor_id, pt.pin_id, pt.enrollment_source,
        pt.source_folder_id, pt.is_active, pt.enrolled_at, pt.updated_at,
        pt.username, pt.creator_display_name,
        pt.title, pt.description, pt.image_url, pt.destination_url,
        pt.domain, pt.clean_domain, pt.is_linkless, pt.board_id, pt.board_name,
        pt.save_count, pt.repin_count, pt.comment_count, pt.share_count,
        pt.daily_save_velocity, pt.delta_saves_24h, pt.delta_repins_24h,
        CASE
          WHEN COALESCE(ws_span.elapsed_days, 0) < 7 THEN NULL
          WHEN COALESCE(pt.save_count, 0) >= ${PINTEREST_CEILING_VALUE}
            OR COALESCE(ws_span.has_ceiling_endpoint, FALSE) = TRUE
            THEN 0::bigint
          ELSE pt.raw_gains_7d
        END AS gains_7d,
        pt.created_at_pinterest, pt.last_scraped_at,
        pt.is_hydrated, pt.is_video, pt.is_product
      FROM paged_tracked pt
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days,
          COALESCE(BOOL_OR(pdm.save_count >= ${PINTEREST_CEILING_VALUE}), FALSE) AS has_ceiling_endpoint
        FROM pins_daily_metrics pdm
        WHERE pt.anchor_date IS NOT NULL
          AND pt.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
          AND pdm.pin_id = pt.pin_id
          AND pdm.recorded_date >= pt.anchor_date
          AND pdm.save_count IS NOT NULL
      ) ws_span ON TRUE
      ORDER BY pt.daily_save_velocity DESC NULLS LAST, pt.enrolled_at DESC, pt.pin_id ASC
    `
  ]);

  const total = Number(countRows?.[0]?.total ?? 0);
  const items = (rows || []).map((row) => ({
    ...row,
    creator_display_name: row.creator_display_name ? decodeHtmlEntities(row.creator_display_name) : null,
    title: row.title ? decodeHtmlEntities(row.title) : null,
    description: row.description ? decodeHtmlEntities(row.description) : null,
    board_name: row.board_name ? decodeHtmlEntities(row.board_name) : null,
    image_url: sanitizeTrackedImageUrl(row.image_url),
    destination_url: sanitizeTrackedDestUrl(row.destination_url),
    save_count: row.save_count !== null && row.save_count !== undefined && row.save_count !== '' && Number.isFinite(Number(row.save_count)) ? Number(row.save_count) : null,
    repin_count: row.repin_count !== null && row.repin_count !== undefined && row.repin_count !== '' && Number.isFinite(Number(row.repin_count)) ? Number(row.repin_count) : null,
    daily_save_velocity: row.daily_save_velocity !== null && row.daily_save_velocity !== undefined && row.daily_save_velocity !== '' && Number.isFinite(Number(row.daily_save_velocity)) ? Number(row.daily_save_velocity) : null,
    delta_saves_24h: row.delta_saves_24h !== null && row.delta_saves_24h !== undefined && row.delta_saves_24h !== '' && Number.isFinite(Number(row.delta_saves_24h)) ? Number(row.delta_saves_24h) : null,
    delta_repins_24h: row.delta_repins_24h !== null && row.delta_repins_24h !== undefined && row.delta_repins_24h !== '' && Number.isFinite(Number(row.delta_repins_24h)) ? Number(row.delta_repins_24h) : null,
    gains_7d: row.gains_7d !== null && row.gains_7d !== undefined && row.gains_7d !== '' && Number.isFinite(Number(row.gains_7d)) ? Number(row.gains_7d) : null
  }));

  return {
    items,
    total,
    limit: safeLimit,
    offset: safeOffset,
    page: Math.floor(safeOffset / safeLimit) + 1,
    total_pages: Math.max(1, Math.ceil(total / safeLimit))
  };
}
