/**
 * src/modules/newborn/keyword-newborn-service.mjs
 *
 * Standalone & Campaign Keyword Newborn Read + Zero-VPS-Egress Extract Service (`< 320 LOC`).
 * Uses Migration 004 partial-index `BitmapOr` predicate (`idx_wnp_ws_source_kw_seen` +
 * `idx_wnp_ws_seed_query_lower_seen`), UTC day windows, workspace-safe velocity, and null-honest medians.
 */

import { parseStrictPositiveInt, toNullableNumber } from '../../lib/validators.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { checkPinterestCircuitBreaker, createHttpError } from '../../http/security-and-response.mjs';
import { getWorkspaceSettingsBundle, resolveVerifiedFolder } from '../workspaces/context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { assertKeywordInWorkspace } from '../keywords/displaced-and-tombstones.mjs';
import { isPgProgrammingError } from '../keywords/trends-cache.mjs';
import { buildNewbornRunProvenanceExistsSql, formatNewbornWireItem } from './provenance-sql-helpers.mjs';
import { sanitizeNewbornRunRow } from './queries.mjs';
import { validateNewbornPreflightSurfaces } from './preflight-surfaces.mjs';
import { createFleetBackedNewbornRun, enqueueNewbornRun } from './run-queue.mjs';

const DAY_MS = 86_400_000;
const VALID_WINDOWS = new Set(['today', 'yesterday', '7d', 'all']);
const VALID_STAGES = new Set(['all', 'discovered', 'watchlist', 'promoted', 'discarded']);
const VALID_SORTS = new Set(['recent', 'saves', 'repins', 'velocity', 'fresh', 'golden_score']);

export function resolveKeywordNewbornUtcWindow(windowParam = 'all', nowMs = Date.now()) {
  let norm = 'all';
  if (windowParam !== null && windowParam !== undefined && windowParam !== '') {
    if (typeof windowParam !== 'string') {
      throw createHttpError(400, 'Invalid window parameter. Allowed values: today, yesterday, 7d, all.', { code: 'BAD_REQUEST' });
    }
    const trimmed = windowParam.trim().toLowerCase();
    norm = trimmed === 'last_7_days' ? '7d' : (trimmed || 'all');
  }
  if (!VALID_WINDOWS.has(norm)) {
    throw createHttpError(400, `Invalid window "${windowParam}". Allowed values: today, yesterday, 7d, all.`, { code: 'BAD_REQUEST' });
  }
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const startOfTodayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const startOfTodayIso = new Date(startOfTodayMs).toISOString();
  const startOfYesterdayIso = new Date(startOfTodayMs - DAY_MS).toISOString();
  const startOf7dIso = new Date(startOfTodayMs - (6 * DAY_MS)).toISOString();
  const bounds = norm === 'today'
    ? { startIso: startOfTodayIso, endIso: null }
    : (norm === 'yesterday'
        ? { startIso: startOfYesterdayIso, endIso: startOfTodayIso }
        : (norm === '7d' ? { startIso: startOf7dIso, endIso: null } : { startIso: null, endIso: null }));
  return { window: norm, ...bounds, startOfTodayIso, startOfYesterdayIso, startOf7dIso };
}

function buildKeywordNewbornOrderBySql(sql, sort, { aliasWnp = 'wnp', aliasUmp = 'ump', velocityExprSql = null } = {}) {
  const isOuter = aliasWnp === 'wnp' && aliasUmp === 'wnp';
  if (sort === 'saves') return isOuter ? sql`ORDER BY wnp.save_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC` : sql`ORDER BY ump.save_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'repins') return isOuter ? sql`ORDER BY wnp.repin_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC` : sql`ORDER BY ump.repin_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'velocity') return velocityExprSql ? sql`ORDER BY ${velocityExprSql} DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC` : sql`ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'fresh') return isOuter ? sql`ORDER BY wnp.created_at_pinterest DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC` : sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'golden_score') return sql`ORDER BY wnp.golden_score DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  return sql`ORDER BY wnp.first_seen_at DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
}

function computeNullHonestMedian(values, decimals = 0) {
  const nums = values.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  const raw = nums.length % 2 !== 0 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Math.round(raw * (10 ** decimals)) / (10 ** decimals);
}

const roundNullable = (val, decimals = 0) => {
  const n = toNullableNumber(val);
  return n === null ? null : Math.round(n * (10 ** decimals)) / (10 ** decimals);
};

async function loadOwnedKeyword(sql, rawKeywordId, rawWorkspaceId) {
  const kid = parseStrictPositiveInt(rawKeywordId);
  if (kid === null) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parseStrictPositiveInt(rawWorkspaceId);
  if (wid === null) throw createHttpError(400, 'Valid positive integer workspaceId is required.', { code: 'BAD_REQUEST' });
  await assertKeywordInWorkspace(sql, kid, wid);
  const tkRows = await sql`SELECT id, keyword FROM tracked_keywords WHERE id = ${kid} LIMIT 1;`;
  const tk = Array.isArray(tkRows) ? tkRows[0] : null;
  if (!tk) throw createHttpError(404, `Keyword ${kid} not found in workspace ${wid}.`, { code: 'NOT_FOUND' });
  return { kid, wid, rawKeyword: String(tk.keyword || '') };
}

async function loadLinkedKeywordSeedQueries(sql, { wid, kid, rawKeyword }) {
  const set = new Set();
  const push = (val) => {
    if (typeof val !== 'string') return;
    const raw = val.trim().toLowerCase();
    if (raw) set.add(raw);
    const decoded = decodeHtmlEntities(val).trim().toLowerCase().replace(/\s+/g, ' ');
    if (decoded) set.add(decoded);
  };
  push(rawKeyword);
  try {
    const rows = await sql`
      SELECT LOWER(BTRIM(term)) AS term
      FROM (
        SELECT tk.canonical_keyword AS term
        FROM tracked_keywords tk
        WHERE tk.id = ${kid} AND tk.canonical_keyword IS NOT NULL AND BTRIM(tk.canonical_keyword) <> ''
        UNION
        SELECT ke.expanded_term AS term
        FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid}
          AND ke.seed_keyword_id = ${kid}
          AND ke.routing_status <> 'dismissed'
          AND ke.expanded_term IS NOT NULL
          AND BTRIM(ke.expanded_term) <> ''
        UNION
        SELECT ke.seed_term AS term
        FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid}
          AND ke.seed_keyword_id = ${kid}
          AND ke.seed_term IS NOT NULL
          AND BTRIM(ke.seed_term) <> ''
        UNION
        SELECT nr_s.q AS term
        FROM newborn_runs nr
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(nr.seed_queries) = 'array' THEN nr.seed_queries ELSE '[]'::jsonb END
        ) AS nr_s(q)
        WHERE nr.workspace_id = ${wid}
          AND nr.config_snapshot->>'source_keyword_id' = ${String(kid)}
          AND BTRIM(nr_s.q) <> ''
      ) linked_terms
      LIMIT 250;
    `;
    for (const r of (Array.isArray(rows) ? rows : [])) push(r?.term);
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
  }
  return Array.from(set).slice(0, 250);
}

function formatKeywordNewbornPin(row, nowMs) {
  const base = formatNewbornWireItem(row);
  const saveVel = toNullableNumber(row.daily_save_velocity ?? row.save_per_day);
  const repinVel = toNullableNumber(row.daily_repin_velocity ?? row.repin_per_day);
  let ageDays = toNullableNumber(row.age_days);
  if (ageDays === null && row.created_at_pinterest) {
    const createdMs = row.created_at_pinterest instanceof Date ? row.created_at_pinterest.getTime() : Date.parse(String(row.created_at_pinterest));
    if (Number.isFinite(createdMs) && createdMs > 0) ageDays = Math.max(0.05, Math.round(((nowMs - createdMs) / DAY_MS) * 10) / 10);
  }
  return {
    ...base,
    save_count: toNullableNumber(row.save_count), repin_count: toNullableNumber(row.repin_count),
    comment_count: toNullableNumber(row.comment_count), share_count: toNullableNumber(row.share_count),
    daily_save_velocity: saveVel, daily_repin_velocity: repinVel, save_per_day: saveVel, repin_per_day: repinVel,
    delta_saves_24h: toNullableNumber(row.delta_saves_24h), delta_repins_24h: toNullableNumber(row.delta_repins_24h),
    age_days: ageDays, is_watchlisted: Boolean(row.is_watchlisted)
  };
}

export async function listKeywordNewbornPins(sql, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const win = resolveKeywordNewbornUtcWindow(options.window, nowMs);
  const rawStage = options.stage === null || options.stage === undefined || options.stage === '' ? 'all' : options.stage;
  if (typeof rawStage !== 'string' || !VALID_STAGES.has(rawStage.trim().toLowerCase())) {
    throw createHttpError(400, `Invalid stage "${rawStage}". Allowed values: all, discovered, watchlist, promoted, discarded.`, { code: 'BAD_REQUEST' });
  }
  const stage = rawStage.trim().toLowerCase();
  const rawSort = options.sort === null || options.sort === undefined || options.sort === '' ? 'recent' : options.sort;
  if (typeof rawSort !== 'string' || !VALID_SORTS.has(rawSort.trim().toLowerCase())) {
    throw createHttpError(400, `Invalid sort "${rawSort}". Allowed values: recent, saves, repins, velocity, fresh, golden_score.`, { code: 'BAD_REQUEST' });
  }
  const sort = rawSort.trim().toLowerCase();
  const limit = Math.min(300, Math.max(1, Number(options.limit) || 100));
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);

  const { kid, wid, rawKeyword } = await loadOwnedKeyword(sql, options.keywordId ?? options.keyword_id, options.workspaceId ?? options.workspace_id);
  const lowerTrimmedKeyword = rawKeyword.trim().toLowerCase();
  const linkedQueries = await loadLinkedKeywordSeedQueries(sql, { wid, kid, rawKeyword });
  const runProvenanceSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`${lowerTrimmedKeyword}`,
    keywordIdSql: sql`${kid}`,
    useRunAliases: true
  });
  const kwMatchSql = sql`(wnp.workspace_id = ${wid} AND ((wnp.workspace_id = ${wid} AND wnp.source_keyword_id = ${kid} AND wnp.source_keyword_id IS NOT NULL) OR (wnp.workspace_id = ${wid} AND LOWER(BTRIM(wnp.seed_query)) = ${lowerTrimmedKeyword} AND wnp.seed_query IS NOT NULL) OR (wnp.workspace_id = ${wid} AND LOWER(BTRIM(wnp.seed_query)) = ANY(${linkedQueries}::text[]) AND wnp.seed_query IS NOT NULL) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ANY(${linkedQueries}::text[])) OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = ANY(${linkedQueries}::text[])) OR ${runProvenanceSql}))`;
  const stageCondSql = stage === 'all' ? sql`wnp.stage <> 'discarded'` : sql`wnp.stage = ${stage}`;
  const windowCondSql = (win.startIso !== null && win.endIso !== null)
    ? sql`(wnp.first_seen_at >= ${win.startIso}::timestamptz AND wnp.first_seen_at < ${win.endIso}::timestamptz)`
    : (win.startIso !== null ? sql`wnp.first_seen_at >= ${win.startIso}::timestamptz` : sql`TRUE`);
  const listAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: sort === 'velocity' ? 'matched_wnp' : 'paged_wnp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const listVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'wnp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const aggAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'agg_wnp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const aggVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'wnp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const orderBySql = buildKeywordNewbornOrderBySql(sql, sort);
  const outerOrderBySql = buildKeywordNewbornOrderBySql(sql, sort, { aliasWnp: 'wnp', aliasUmp: 'wnp' });
  const listQueryPromise = sort === 'velocity'
    ? sql`
        WITH matched_wnp AS (
          SELECT
            wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
            wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query, wnp.discovery_board_name, wnp.discovery_board_url,
            wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
            wnp.consecutive_qualifying_days, wnp.promoted_destinations, wnp.watchlist_added_at, wnp.promoted_at,
            wnp.first_seen_at, wnp.last_seen_at, wnp.metadata
          FROM workspace_newborn_pins wnp
          WHERE ${kwMatchSql} AND ${stageCondSql} AND ${windowCondSql}
        ),
        ${listAnchorsCteSql}
        SELECT
          wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
          wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query, wnp.discovery_board_name, wnp.discovery_board_url,
          wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
          wnp.consecutive_qualifying_days, wnp.promoted_destinations, wnp.watchlist_added_at, wnp.promoted_at,
          wnp.first_seen_at, wnp.last_seen_at, wnp.metadata,
          ump.title, ump.description, ump.image_url, ump.dominant_color, ump.destination_url, ump.domain,
          ump.clean_domain, ump.is_linkless, ump.is_video, ump.is_product, ump.is_repin, ump.upload_provenance,
          ump.creation_method AS raw_creation_method, ump.created_at_pinterest,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
          ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
          ws_vel.delta_saves_24h, ws_vel.delta_repins_24h, ws_vel.is_day1_blocked,
          ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
          COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
          ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name, COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
          CASE WHEN ump.created_at_pinterest IS NOT NULL
            THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
            ELSE NULL END AS age_days,
          (ww.entity_key IS NOT NULL) AS is_watchlisted
        FROM matched_wnp wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = wnp.pin_id
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = wnp.pin_id
        LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (wnp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
        ${listVelLateralSql}
        ${orderBySql}
        LIMIT ${limit} OFFSET ${offset};
      `
    : sql`
        WITH paged_wnp AS (
          SELECT
            wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
            wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query, wnp.discovery_board_name, wnp.discovery_board_url,
            wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
            wnp.consecutive_qualifying_days, wnp.promoted_destinations, wnp.watchlist_added_at, wnp.promoted_at,
            wnp.first_seen_at, wnp.last_seen_at, wnp.metadata,
            ump.title, ump.description, ump.image_url, ump.dominant_color, ump.destination_url, ump.domain,
            ump.clean_domain, ump.is_linkless, ump.is_video, ump.is_product, ump.is_repin, ump.upload_provenance,
            ump.creation_method AS raw_creation_method, ump.created_at_pinterest,
            ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
            ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
            COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
            ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name, COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
            CASE WHEN ump.created_at_pinterest IS NOT NULL
              THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
              ELSE NULL END AS age_days
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE ${kwMatchSql} AND ${stageCondSql} AND ${windowCondSql}
          ${orderBySql}
          LIMIT ${limit} OFFSET ${offset}
        ),
        ${listAnchorsCteSql}
        SELECT
          wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
          wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query, wnp.discovery_board_name, wnp.discovery_board_url,
          wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
          wnp.consecutive_qualifying_days, wnp.promoted_destinations, wnp.watchlist_added_at, wnp.promoted_at,
          wnp.first_seen_at, wnp.last_seen_at, wnp.metadata,
          wnp.title, wnp.description, wnp.image_url, wnp.dominant_color, wnp.destination_url, wnp.domain,
          wnp.clean_domain, wnp.is_linkless, wnp.is_video, wnp.is_product, wnp.is_repin, wnp.upload_provenance,
          wnp.raw_creation_method, wnp.created_at_pinterest,
          wnp.save_count, wnp.repin_count, wnp.comment_count, wnp.share_count,
          ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
          ws_vel.delta_saves_24h, ws_vel.delta_repins_24h, ws_vel.is_day1_blocked,
          wnp.visual_annotations, wnp.creator_username, wnp.pinner_username, wnp.origin_creator_username,
          wnp.effective_creator_username, wnp.board_id, wnp.board_name, wnp.board_url, wnp.age_days,
          (ww.entity_key IS NOT NULL) AS is_watchlisted
        FROM paged_wnp wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = wnp.pin_id
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = wnp.pin_id
        LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (wnp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
        ${listVelLateralSql}
        ${outerOrderBySql};
      `;

  const [rows, aggRows] = await Promise.all([
    listQueryPromise,
    sql`
      WITH agg_wnp AS (
        SELECT wnp.pin_id, wnp.stage, wnp.first_seen_at
        FROM workspace_newborn_pins wnp
        WHERE ${kwMatchSql}
      ),
      ${aggAnchorsCteSql}
      SELECT
        COUNT(*) FILTER (WHERE ${stageCondSql} AND ${windowCondSql})::int AS total,
        COUNT(*) FILTER (WHERE ${stageCondSql} AND wnp.first_seen_at >= ${win.startOfTodayIso}::timestamptz)::int AS win_today,
        COUNT(*) FILTER (WHERE ${stageCondSql} AND wnp.first_seen_at >= ${win.startOfYesterdayIso}::timestamptz AND wnp.first_seen_at < ${win.startOfTodayIso}::timestamptz)::int AS win_yesterday,
        COUNT(*) FILTER (WHERE ${stageCondSql} AND wnp.first_seen_at >= ${win.startOf7dIso}::timestamptz)::int AS win_7d,
        COUNT(*) FILTER (WHERE ${stageCondSql})::int AS win_all,
        COUNT(*) FILTER (WHERE wnp.stage = 'discovered' AND ${windowCondSql})::int AS stage_discovered,
        COUNT(*) FILTER (WHERE wnp.stage = 'watchlist' AND ${windowCondSql})::int AS stage_watchlist,
        COUNT(*) FILTER (WHERE wnp.stage = 'promoted' AND ${windowCondSql})::int AS stage_promoted,
        COUNT(*) FILTER (WHERE wnp.stage = 'discarded' AND ${windowCondSql})::int AS stage_discarded,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count) FILTER (WHERE ${stageCondSql} AND ${windowCondSql} AND ump.save_count IS NOT NULL) AS median_saves,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.repin_count) FILTER (WHERE ${stageCondSql} AND ${windowCondSql} AND ump.repin_count IS NOT NULL) AS median_repins,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY GREATEST(0.05, EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)) FILTER (WHERE ${stageCondSql} AND ${windowCondSql} AND ump.created_at_pinterest IS NOT NULL) AS median_age_days,
        AVG(ws_vel.daily_save_velocity) FILTER (WHERE ${stageCondSql} AND ${windowCondSql}) AS avg_daily_save_velocity,
        COUNT(*) FILTER (WHERE ${stageCondSql} AND ${windowCondSql} AND ww.entity_key IS NOT NULL)::int AS watchlisted_count,
        COUNT(*) FILTER (WHERE ${stageCondSql} AND ${windowCondSql} AND wnp.stage = 'promoted')::int AS promoted_count
      FROM agg_wnp wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = wnp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = wnp.pin_id
      LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (wnp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
      ${aggVelLateralSql};
    `
  ]);

  const pins = (Array.isArray(rows) ? rows : []).map((r) => formatKeywordNewbornPin(r, nowMs));
  const agg = Array.isArray(aggRows) && aggRows.length > 0 ? aggRows[0] : null;
  const total = agg ? Number(agg.total || 0) : pins.length;
  const velNums = pins.map((p) => p.daily_save_velocity).filter((v) => v !== null);

  return {
    success: true, workspace_id: wid, keyword_id: kid, keyword: decodeHtmlEntities(rawKeyword),
    window: win.window, stage, total,
    window_counts: {
      today: agg ? Number(agg.win_today || 0) : 0, yesterday: agg ? Number(agg.win_yesterday || 0) : 0,
      '7d': agg ? Number(agg.win_7d || 0) : 0, all: agg ? Number(agg.win_all || 0) : pins.length
    },
    stage_counts: {
      discovered: agg ? Number(agg.stage_discovered || 0) : pins.filter((p) => p.stage === 'discovered').length,
      watchlist: agg ? Number(agg.stage_watchlist || 0) : pins.filter((p) => p.stage === 'watchlist').length,
      promoted: agg ? Number(agg.stage_promoted || 0) : pins.filter((p) => p.stage === 'promoted').length,
      discarded: agg ? Number(agg.stage_discarded || 0) : pins.filter((p) => p.stage === 'discarded').length
    },
    summary: {
      total_pins: total,
      median_saves: agg ? roundNullable(agg.median_saves, 0) : computeNullHonestMedian(pins.map((p) => p.save_count), 0),
      median_repins: agg ? roundNullable(agg.median_repins, 0) : computeNullHonestMedian(pins.map((p) => p.repin_count), 0),
      median_age_days: agg ? roundNullable(agg.median_age_days, 1) : computeNullHonestMedian(pins.map((p) => p.age_days), 1),
      avg_daily_save_velocity: agg
        ? roundNullable(agg.avg_daily_save_velocity, 1)
        : (velNums.length > 0 ? Math.round((velNums.reduce((a, b) => a + b, 0) / velNums.length) * 10) / 10 : null),
      watchlisted_count: agg ? Number(agg.watchlisted_count || 0) : pins.filter((p) => p.is_watchlisted).length,
      promoted_count: agg ? Number(agg.promoted_count || 0) : pins.filter((p) => p.stage === 'promoted').length
    },
    pins, items: pins
  };
}

export async function extractKeywordNewbornPins(sql, options = {}) {
  // 1. Strict 400 validation upfront (zero DB queries on malformed input)
  if (options.body !== null && options.body !== undefined && (typeof options.body !== 'object' || Array.isArray(options.body))) {
    throw createHttpError(400, 'Request body must be a JSON object.', { code: 'BAD_REQUEST' });
  }
  const body = options.body || {};

  const kid = parseStrictPositiveInt(options.keywordId ?? options.keyword_id);
  if (kid === null) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parseStrictPositiveInt(options.workspaceId ?? options.workspace_id);
  if (wid === null) throw createHttpError(400, 'Valid positive integer workspaceId is required.', { code: 'BAD_REQUEST' });

  const rawFolderId = body.folder_id !== undefined ? body.folder_id : (body.folderId !== undefined ? body.folderId : null);
  let folderId = null;
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    folderId = parseStrictPositiveInt(rawFolderId);
    if (folderId === null) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
  }

  const rawOverrides = body.settings_overrides ?? body.overrides ?? null;
  if (rawOverrides !== null && (typeof rawOverrides !== 'object' || Array.isArray(rawOverrides))) {
    throw createHttpError(400, 'settings_overrides must be a plain object.', { code: 'BAD_REQUEST' });
  }

  let requestedMode = null;
  if (body.execution_mode !== undefined && body.execution_mode !== null) {
    if (typeof body.execution_mode !== 'string') {
      throw createHttpError(400, 'execution_mode must be a string.', { code: 'BAD_REQUEST' });
    }
    const normReq = body.execution_mode.trim().toLowerCase() || 'fleet';
    if (normReq !== 'fleet' && normReq !== 'direct' && normReq !== 'auto') {
      throw createHttpError(400, `Invalid execution_mode "${body.execution_mode}". Expected fleet, direct, or auto.`, { code: 'BAD_REQUEST' });
    }
    requestedMode = normReq === 'auto' ? 'fleet' : normReq;
  }

  // 2. Strict 404 ownership checks (keyword & optional campaign folder)
  const { rawKeyword } = await loadOwnedKeyword(sql, kid, wid);
  const cleanKeyword = rawKeyword.trim().toLowerCase();
  if (!cleanKeyword) throw createHttpError(400, 'Keyword text is empty.', { code: 'BAD_REQUEST' });

  let folderRow = null;
  if (folderId !== null) {
    folderRow = await resolveVerifiedFolder(sql, folderId, wid);
  }

  // 3. Strict 409 campaign pause / disabled check
  if (folderRow && isNewbornFolderPaused(folderRow)) {
    const isDisabled = folderRow?.newborn_crawl_enabled === false;
    throw createHttpError(
      409,
      isDisabled ? `Newborn discovery crawling is disabled for campaign folder ${folderId}.` : `Campaign folder ${folderId} is paused or fleet crawling is blocked.`,
      { code: isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED' }
    );
  }

  // 4. Settings bundle, surface preflight & dispatch (503 fleet / 429 direct CB)
  const env = options.env || null;
  const bundle = await getWorkspaceSettingsBundle(sql, wid, { includeNewborn: true, includeCookieEnc: true, env: env || {} });
  const wsSettings = bundle?.wsSettings || null;
  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId: wid, env, settingsOverrides: rawOverrides, isSnowball: false,
    wsSettings, resolvedCookie: bundle?.resolvedCookie || null, preloadedRow: bundle ? bundle.newbornSettings : undefined
  });
  if (!preflight.ok) {
    return { status: preflight.status || 400, payload: { success: false, error: preflight.error, message: preflight.message, guest_dead_surfaces: preflight.guest_dead_surfaces || [] } };
  }

  const effectiveMode = requestedMode || (() => {
    const wsMode = typeof wsSettings?.execution_mode === 'string' ? (wsSettings.execution_mode.trim().toLowerCase() || 'fleet') : 'fleet';
    return wsMode === 'direct' ? 'direct' : 'fleet';
  })();

  const preflightMeta = preflight.warnings.length > 0 ? { preflight_warnings: preflight.warnings, stripped_surfaces: preflight.stripped_surfaces } : {};
  const decodedKeyword = decodeHtmlEntities(rawKeyword);
  const sanitizeRunPayload = (res) => (res.run ? { ...res, run: sanitizeNewbornRunRow(res.run) } : res);

  if (effectiveMode === 'fleet') {
    const fleetRes = await createFleetBackedNewbornRun(sql, {
      runType: 'discovery', folderId, workspaceId: wid, shards: 1,
      seedQueries: [cleanKeyword], selectedKeywords: [cleanKeyword],
      settingsOverrides: preflight.sanitized_overrides, wsSettings, verifiedFolder: folderRow, env
    });
    if (!fleetRes.ok) {
      return {
        status: fleetRes.status || (fleetRes.missingToken ? 503 : 502),
        payload: { success: false, error: fleetRes.error || (fleetRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED'), message: fleetRes.message || 'Failed to dispatch Fleet Newborn extraction.' }
      };
    }
    return { status: 202, payload: { success: true, ok: true, queued: true, execution_mode: 'fleet', keyword_id: kid, keyword: decodedKeyword, ...preflightMeta, ...sanitizeRunPayload(fleetRes) } };
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) return { status: 429, circuitBreaker: cb };

  const queued = await enqueueNewbornRun(sql, {
    runType: 'discovery', folderId, workspaceId: wid, seedQueries: [cleanKeyword],
    sourceKeywordId: kid, rootSeedQuery: cleanKeyword,
    settingsOverrides: preflight.sanitized_overrides, enableRelatedPins: false,
    routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
    env, ctx: options.ctx || null, wsSettings, resolvedCookie: bundle?.resolvedCookie || null,
    preloadedRow: bundle ? bundle.newbornSettings : undefined, verifiedFolder: folderRow
  });
  return { status: 202, payload: { success: true, ok: true, queued: true, execution_mode: 'direct', keyword_id: kid, keyword: decodedKeyword, ...preflightMeta, ...sanitizeRunPayload(queued) } };
}
