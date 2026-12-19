/**
 * src/modules/newborn/keyword-newborn-helpers.mjs
 *
 * Internal UTC window, enum validation, SQL ordering, ownership lookup, and
 * wire formatting helpers extracted from `keyword-newborn-service.mjs`.
 */

import { parseStrictPositiveInt, toNullableNumber } from '../../lib/validators.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { assertKeywordInWorkspace } from '../keywords/displaced-and-tombstones.mjs';
import { isPgProgrammingError } from '../keywords/trends-cache.mjs';
import { formatNewbornWireItem } from './provenance-sql-helpers.mjs';

const DAY_MS = 86_400_000;
const VALID_WINDOWS = new Set(['today', 'yesterday', '7d', 'all']);
export const VALID_STAGES = new Set(['all', 'discovered', 'watchlist', 'promoted', 'discarded']);
export const VALID_SORTS = new Set(['recent', 'saves', 'repins', 'velocity', 'fresh', 'golden_score']);

export function parseEnumParam(raw, fallback, allowedSet, label) {
  const effective = (raw === null || raw === undefined || raw === '') ? fallback : raw;
  if (typeof effective !== 'string' || !allowedSet.has(effective.trim().toLowerCase())) {
    throw createHttpError(400, `Invalid ${label} "${effective}". Allowed values: ${Array.from(allowedSet).join(', ')}.`, { code: 'BAD_REQUEST' });
  }
  return effective.trim().toLowerCase();
}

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

export function buildKeywordNewbornOrderBySql(sql, sort, { aliasWnp = 'wnp', aliasUmp = 'ump', velocityExprSql = null } = {}) {
  const isOuter = aliasWnp === 'wnp' && aliasUmp === 'wnp';
  const metricPrefix = isOuter ? sql`wnp` : sql`ump`;
  if (sort === 'saves') return sql`ORDER BY ${metricPrefix}.save_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'repins') return sql`ORDER BY ${metricPrefix}.repin_count DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'velocity') return sql`ORDER BY ${velocityExprSql || sql`ws_vel.daily_save_velocity`} DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'fresh') return sql`ORDER BY ${metricPrefix}.created_at_pinterest DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'golden_score') return sql`ORDER BY wnp.golden_score DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  return sql`ORDER BY wnp.first_seen_at DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
}

export function computeNullHonestMedian(values, decimals = 0) {
  const nums = values.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  const raw = nums.length % 2 !== 0 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Math.round(raw * (10 ** decimals)) / (10 ** decimals);
}

export const roundNullable = (val, decimals = 0) => {
  const n = toNullableNumber(val);
  return n === null ? null : Math.round(n * (10 ** decimals)) / (10 ** decimals);
};

export async function loadOwnedKeyword(sql, rawKeywordId, rawWorkspaceId) {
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

export async function loadLinkedKeywordSeedQueries(sql, { wid, kid, rawKeyword }) {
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
        SELECT tk.canonical_keyword AS term FROM tracked_keywords tk
        WHERE tk.id = ${kid} AND tk.canonical_keyword IS NOT NULL AND BTRIM(tk.canonical_keyword) <> ''
        UNION
        SELECT ke.expanded_term AS term FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed'
          AND ke.expanded_term IS NOT NULL AND BTRIM(ke.expanded_term) <> ''
        UNION
        SELECT ke.seed_term AS term FROM keyword_expansions ke
        WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid}
          AND ke.seed_term IS NOT NULL AND BTRIM(ke.seed_term) <> ''
        UNION
        SELECT nr_s.q AS term FROM newborn_runs nr
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(nr.seed_queries) = 'array' THEN nr.seed_queries ELSE '[]'::jsonb END
        ) AS nr_s(q)
        WHERE nr.workspace_id = ${wid} AND nr.config_snapshot->>'source_keyword_id' = ${String(kid)} AND BTRIM(nr_s.q) <> ''
      ) linked_terms
      LIMIT 250;
    `;
    for (const r of (Array.isArray(rows) ? rows : [])) push(r?.term);
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
  }
  return Array.from(set).slice(0, 250);
}

export function formatKeywordNewbornPin(row, nowMs) {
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
