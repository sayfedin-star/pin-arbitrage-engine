/**
 * src/modules/keywords/serp-newborn-capture.mjs
 *
 * Post-SERP Zero-Cost Daily Page-1 Newborn Catch (`stageSerpNewbornDualCapture`),
 * extracted from `src/modules/keywords/serp-crawler-post.mjs` (`< 200 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../workspaces/context.mjs';
import { resolvePinVerifiedAgeDays } from '../related-pins/rule-evaluator.mjs';

/**
 * Post-SERP Zero-Cost Daily Page-1 Newborn Catch:
 * Stages qualifying fresh Page-1 SERP pins into `workspace_newborn_pins` (after `ingestPinsBatch`),
 * permanently skipping any pin previously marked `stage = 'discarded'` in this workspace.
 */
export async function stageSerpNewbornDualCapture(db, {
  workspaceId = 1,
  folderId = null,
  keywordId = null,
  keywordText = '',
  pins = [],
  appSettings = {}
} = {}) {
  if (typeof db !== 'function' || !Array.isArray(pins) || pins.length === 0) {
    return { staged_count: 0 };
  }

  const maxAgeDays = Math.max(1, Math.min(3650, Number(appSettings?.max_pin_age_days ?? 30) || 30));
  const minRepins = Math.max(0, Number(appSettings?.min_repin_count ?? 1500) || 0);
  const minSaves = WORKSPACE_OPERATIONAL_DEFAULTS.min_save_count;
  const nowMs = Date.now();

  const stagedById = new Map();
  for (const p of pins) {
    if (isPinTombstoned(p)) continue;
    const pid = String(p?.pin_id || '').trim();
    if (!pid || stagedById.has(pid)) continue;
    const ageDays = resolvePinVerifiedAgeDays(p, nowMs);
    if (ageDays === null || ageDays > maxAgeDays) continue;

    const saves = Number(p.save_count ?? 0) || 0;
    const repins = Number(p.repin_count ?? 0) || 0;
    const meetsRepins = minRepins <= 0 || repins >= minRepins;
    const meetsSaves = minSaves <= 0 || saves >= minSaves;
    if (!meetsRepins || !meetsSaves) continue;

    const rawFollowerCount = p.metadata?.pinner?.follower_count;
    const followerCount = (
      rawFollowerCount !== null &&
      rawFollowerCount !== undefined &&
      rawFollowerCount !== '' &&
      Number.isFinite(Number(rawFollowerCount))
    ) ? Math.max(0, Number(rawFollowerCount)) : null;
    const outlierRatio = (followerCount !== null && saves > 0)
      ? Number((saves / Math.max(followerCount, 50)).toFixed(4))
      : null;
    const rawGolden = (saves + repins * 1.5) / Math.max(1, ageDays);
    const goldenScore = Math.min(100, Math.max(0, Number(rawGolden.toFixed(2))));

    stagedById.set(pid, {
      workspace_id: workspaceId,
      pin_id: pid,
      folder_id: folderId,
      source_keyword_id: keywordId,
      seed_query: String(keywordText || '').slice(0, 240),
      golden_score: goldenScore,
      is_golden_pin: goldenScore >= 10 || repins >= Math.max(20, minRepins),
      outlier_ratio: outlierRatio,
      discovery_board_name: p.board_name || p.metadata?.board_name || null,
      discovery_board_url: p.board_url || p.metadata?.board_url || null,
      metadata: {
        captured_from: 'serp_dual_capture',
        rank_position: p.rank_position ?? null,
        guest_rank_position: p.guest_rank_position ?? null,
        pinner_follower_count: followerCount,
        pinner_pin_count: p.metadata?.pinner?.pin_count ?? null
      }
    });
  }

  const rows = Array.from(stagedById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (rows.length === 0) return { staged_count: 0 };

  const inserted = await db`
    INSERT INTO workspace_newborn_pins (
      workspace_id, pin_id, stage, qualified, folder_id, source_keyword_id,
      first_surface, discovered_surfaces, seed_query,
      discovery_board_name, discovery_board_url,
      golden_score, is_golden_pin, outlier_ratio,
      first_seen_at, last_seen_at, updated_at, metadata
    )
    SELECT
      r.workspace_id,
      r.pin_id,
      'discovered',
      TRUE,
      r.folder_id,
      r.source_keyword_id,
      'serp_dual_capture',
      '["serp_dual_capture"]'::jsonb,
      r.seed_query,
      r.discovery_board_name,
      r.discovery_board_url,
      r.golden_score,
      r.is_golden_pin,
      r.outlier_ratio,
      NOW(),
      NOW(),
      NOW(),
      COALESCE(r.metadata, '{}'::jsonb)
    FROM jsonb_to_recordset(${jsonbParam(db, rows)}) AS r(
      workspace_id int,
      pin_id varchar,
      folder_id int,
      source_keyword_id int,
      seed_query text,
      golden_score double precision,
      is_golden_pin boolean,
      outlier_ratio double precision,
      discovery_board_name text,
      discovery_board_url text,
      metadata jsonb
    )
    WHERE EXISTS (
      SELECT 1 FROM universal_master_pins ump
      WHERE ump.pin_id = r.pin_id
        AND ${liveMasterPinPredicateSql(db, 'ump')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM workspace_newborn_pins d
      WHERE d.workspace_id = r.workspace_id
        AND d.pin_id = r.pin_id
        AND d.stage = 'discarded'
    )
    ORDER BY r.pin_id ASC
    ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
      qualified = TRUE,
      folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
      source_keyword_id = COALESCE(workspace_newborn_pins.source_keyword_id, EXCLUDED.source_keyword_id),
      seed_query = COALESCE(NULLIF(workspace_newborn_pins.seed_query, ''), EXCLUDED.seed_query),
      golden_score = GREATEST(workspace_newborn_pins.golden_score, EXCLUDED.golden_score),
      is_golden_pin = workspace_newborn_pins.is_golden_pin OR EXCLUDED.is_golden_pin,
      outlier_ratio = COALESCE(EXCLUDED.outlier_ratio, workspace_newborn_pins.outlier_ratio),
      discovered_surfaces = CASE
        WHEN workspace_newborn_pins.discovered_surfaces ? 'serp_dual_capture' THEN workspace_newborn_pins.discovered_surfaces
        ELSE workspace_newborn_pins.discovered_surfaces || '["serp_dual_capture"]'::jsonb
      END,
      last_seen_at = NOW(),
      updated_at = NOW()
    WHERE workspace_newborn_pins.stage <> 'discarded'
    RETURNING pin_id;
  `;

  return { staged_count: Array.isArray(inserted) ? inserted.length : 0 };
}
