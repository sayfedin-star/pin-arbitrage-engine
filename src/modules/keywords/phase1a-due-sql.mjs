/**
 * src/modules/keywords/phase1a-due-sql.mjs
 *
 * Canonical Layer-4 SSOT for Phase 1A SERP active-keyword scope, freshness/completion,
 * and due-keyword SQL predicates (shared by Stage-1A resume evaluation & Stage-8 digest).
 *
 * Schema fact (`public.keyword_folders`): has NO `is_active` or `paused_at` columns;
 * active SERP campaign eligibility is strictly `kfi.is_active = TRUE AND
 * (COALESCE(kf.serp_crawl_enabled, TRUE) = TRUE)` OR ungrouped active workspace keywords.
 */

import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';

const UTC_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ISO_TS_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/;
const VALID_CLAIM_MODES = new Set(['all', 'dual', 'guest_only', 'guest_fallback', 'auth_only']);

function assertValidCalendarDatePrefix(dateStr, label, rawInput) {
  const year = Number(dateStr.slice(0, 4));
  const month = Number(dateStr.slice(5, 7));
  const day = Number(dateStr.slice(8, 10));
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime())
    || dt.getUTCFullYear() !== year
    || dt.getUTCMonth() + 1 !== month
    || dt.getUTCDate() !== day
  ) {
    throw new TypeError(`Invalid ${label} calendar date: ${JSON.stringify(rawInput)}`);
  }
}

function validateOptionalUtcDate(utcDate) {
  if (utcDate === null || utcDate === undefined) return null;
  if (typeof utcDate !== 'string') {
    throw new TypeError(`Invalid utcDate (expected YYYY-MM-DD string): ${JSON.stringify(utcDate)}`);
  }
  const clean = utcDate.trim();
  if (!UTC_DATE_RE.test(clean)) {
    throw new TypeError(`Invalid utcDate format (expected YYYY-MM-DD): ${JSON.stringify(utcDate)}`);
  }
  assertValidCalendarDatePrefix(clean, 'utcDate', utcDate);
  return clean;
}

function validateOptionalStaleBeforeIso(staleBeforeIso) {
  if (staleBeforeIso === null || staleBeforeIso === undefined) return null;
  if (typeof staleBeforeIso !== 'string') {
    throw new TypeError(`Invalid staleBeforeIso (expected ISO-8601 string): ${JSON.stringify(staleBeforeIso)}`);
  }
  const clean = staleBeforeIso.trim();
  if (!ISO_TS_RE.test(clean)) {
    throw new TypeError(`Invalid staleBeforeIso format: ${JSON.stringify(staleBeforeIso)}`);
  }
  assertValidCalendarDatePrefix(clean.slice(0, 10), 'staleBeforeIso', staleBeforeIso);
  if (!Number.isFinite(Date.parse(clean))) {
    throw new TypeError(`Unparseable staleBeforeIso timestamp: ${JSON.stringify(staleBeforeIso)}`);
  }
  return clean;
}

function validateOptionalFolderId(folderId) {
  if (folderId === null || folderId === undefined) return null;
  if (typeof folderId !== 'number' || !Number.isSafeInteger(folderId) || folderId <= 0) {
    throw new TypeError(`Invalid folderId (expected positive safe integer or null): ${JSON.stringify(folderId)}`);
  }
  return folderId;
}

function validateClaimMode(claimMode) {
  if (typeof claimMode !== 'string' || !VALID_CLAIM_MODES.has(claimMode)) {
    throw new TypeError(`Invalid claimMode (expected 'all' | 'dual' | 'guest_only' | 'guest_fallback' | 'auth_only'): ${JSON.stringify(claimMode)}`);
  }
  return claimMode;
}

function buildPhase1aCompletedFreshRaw({
  wkAlias = 'wk',
  utcDate = null,
  todayUtcIso = null,
  staleBeforeIso = null,
  claimMode = 'all'
} = {}) {
  const w = assertSafeTableAlias(wkAlias);
  const parsedUtcDate = validateOptionalUtcDate(utcDate);
  const parsedTodayUtcIso = validateOptionalUtcDate(todayUtcIso);
  const cleanUtcDate = parsedUtcDate ?? parsedTodayUtcIso;
  const cleanStaleIso = validateOptionalStaleBeforeIso(staleBeforeIso);
  if (cleanUtcDate === null && cleanStaleIso === null) {
    throw new TypeError('Phase 1A freshness predicate requires at least one of utcDate or staleBeforeIso.');
  }
  const cleanMode = validateClaimMode(claimMode);
  const fresh = (col) => (
    cleanStaleIso !== null
      ? `(${w}.${col} IS NOT NULL AND ${w}.${col} >= '${cleanStaleIso}'::timestamptz)`
      : `(${w}.${col} IS NOT NULL AND (${w}.${col} AT TIME ZONE 'UTC')::date >= '${cleanUtcDate}'::date)`
  );
  if (cleanMode === 'guest_only' || cleanMode === 'guest_fallback') {
    return `(${fresh('last_guest_crawled_at')} OR (${fresh('last_crawled_at')} AND COALESCE(${w}.last_crawl_status, 'pending') = 'ok'))`;
  }
  if (cleanMode === 'auth_only') {
    return `(${fresh('last_auth_crawled_at')} AND COALESCE(${w}.last_crawl_status, 'pending') = 'ok')`;
  }
  return `(${fresh('last_crawled_at')} AND COALESCE(${w}.last_crawl_status, 'pending') = 'ok')`;
}

/**
 * Resolves the canonical Phase 1A claim mode for a workspace from live cookie-pool counts:
 *  - >= 1 healthy cookie -> `'dual'` (Auth + Guest, or same-day Guest skip)
 *  - >= 1 enabled cookie (all cooling/unhealthy) -> `'guest_fallback'` (Guest-only pass marked `'partial'`)
 *  - 0 enabled cookies -> `'guest_only'` (pure K = 0 Guest completion)
 */
export function resolveWorkspacePhase1AClaimMode(opts = {}) {
  const { enabledCookieCount = 0, healthyCookieCount = 0 } = opts || {};
  if (typeof healthyCookieCount !== 'boolean' && Number.isFinite(Number(healthyCookieCount)) && Number(healthyCookieCount) >= 1) {
    return 'dual';
  }
  if (typeof enabledCookieCount !== 'boolean' && Number.isFinite(Number(enabledCookieCount)) && Number(enabledCookieCount) >= 1) {
    return 'guest_fallback';
  }
  return 'guest_only';
}

/**
 * Active SERP keyword scope predicate over `public.workspace_keywords` alias `wkAlias`:
 * active folder item in a SERP-enabled campaign (`COALESCE(kf.serp_crawl_enabled, TRUE) = TRUE`),
 * OR (when `folderId === null`) ungrouped active workspace keyword.
 */
export function activePhase1aKeywordScopeSql(sql, { wkAlias = 'wk', folderId = null } = {}) {
  const w = assertSafeTableAlias(wkAlias);
  const fid = validateOptionalFolderId(folderId);
  if (fid !== null) {
    return makeRawSqlFragment(
      sql,
      `(EXISTS (SELECT 1 FROM public.keyword_folder_items kfi JOIN public.keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id WHERE kfi.workspace_id = ${w}.workspace_id AND kfi.keyword_id = ${w}.keyword_id AND kfi.folder_id = ${fid} AND kfi.is_active = TRUE AND (COALESCE(kf.serp_crawl_enabled, TRUE) = TRUE)))`
    );
  }
  return makeRawSqlFragment(
    sql,
    `(EXISTS (SELECT 1 FROM public.keyword_folder_items kfi JOIN public.keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id WHERE kfi.workspace_id = ${w}.workspace_id AND kfi.keyword_id = ${w}.keyword_id AND kfi.is_active = TRUE AND (COALESCE(kf.serp_crawl_enabled, TRUE) = TRUE)) OR NOT EXISTS (SELECT 1 FROM public.keyword_folder_items kfi_u WHERE kfi_u.workspace_id = ${w}.workspace_id AND kfi_u.keyword_id = ${w}.keyword_id))`
  );
}

/**
 * Strict 2-valued SQL predicate returning TRUE iff a `workspace_keywords` row completed
 * Phase 1A cleanly within the current freshness window (`staleBeforeIso` or `utcDate`).
 */
export function isPhase1aCompletedFreshSql(sql, opts = {}) {
  return makeRawSqlFragment(sql, buildPhase1aCompletedFreshRaw(opts));
}

/**
 * Exact logical complement of `isPhase1aCompletedFreshSql` (`NOT (...)`), returning TRUE
 * iff a `workspace_keywords` row is still due for Phase 1A SERP harvesting.
 */
export function isPhase1aDueSql(sql, opts = {}) {
  return makeRawSqlFragment(sql, `NOT (${buildPhase1aCompletedFreshRaw(opts)})`);
}
