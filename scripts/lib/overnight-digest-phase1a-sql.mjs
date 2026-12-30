/**
 * scripts/lib/overnight-digest-phase1a-sql.mjs
 *
 * Extracted Stage 8 Overnight Digest Phase 1A SQL collector (`<= 418 NL`, 0 SCCs):
 *   1. Cookie-enabled workspace Auth-SERP quality (`enabled_cookies > 0`, independent of `guest_only_discovery`)
 *   2. ALL-workspace active `workspace_keywords` coverage (`active_keywords_total`, `active_crawled_today`,
 *      `uncrawled_keywords_today`, `coverage_ratio`) & expired/unreleased `stranded_leases_count`
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { roundTo } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  activePhase1aKeywordScopeSql,
  isPhase1aCompletedFreshSql,
  isPhase1aDueSql
} from '../../src/modules/keywords/phase1a-due-sql.mjs';

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export async function collectPhase1AAuthTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = {
    cookie_enabled_workspaces: 0, enabled_cookies: 0, crawled_keywords_today: 0,
    clean_auth_keywords_today: 0, soft_blocked_today: 0, partial_today: 0,
    missing_auth_today: 0, degraded_keywords_today: 0, degraded_ratio: 0,
    active_keywords_total: 0, active_crawled_today: 0, uncrawled_keywords_today: 0,
    coverage_ratio: 1, stranded_leases_count: 0,
    workspaces: []
  };
  if (typeof sql !== 'function') return base;
  const cleanUtcDate = String(utcDate || '').trim() || new Date().toISOString().slice(0, 10);
  try {
    const scopeSql = activePhase1aKeywordScopeSql(sql, { wkAlias: 'wk' });
    const completedFreshSql = isPhase1aCompletedFreshSql(sql, { wkAlias: 'wk', utcDate: cleanUtcDate });
    const dueSql = isPhase1aDueSql(sql, { wkAlias: 'wk', utcDate: cleanUtcDate });
    const [rows, coverageRows] = await Promise.all([
      sql`
        WITH cookie_enabled_ws AS (
          SELECT
            w.id AS workspace_id,
            COUNT(wcp.id) FILTER (WHERE wcp.is_enabled = TRUE)::int AS enabled_cookies
          FROM public.workspaces w
          INNER JOIN public.workspace_cookie_pool wcp ON wcp.workspace_id = w.id
          WHERE (${workspaceId}::int IS NULL OR w.id = ${workspaceId}::int)
          GROUP BY w.id
          HAVING COUNT(wcp.id) FILTER (WHERE wcp.is_enabled = TRUE) > 0
        ),
        today_kw AS (
          SELECT
            cew.workspace_id, cew.enabled_cookies, wk.keyword_id, wk.last_crawl_status,
            ((wk.last_auth_crawled_at AT TIME ZONE 'UTC')::date = ${cleanUtcDate}::date) AS auth_crawled_today
          FROM cookie_enabled_ws cew
          LEFT JOIN public.workspace_keywords wk
            ON wk.workspace_id = cew.workspace_id
           AND wk.is_active = TRUE
           AND (
             (wk.last_crawled_at AT TIME ZONE 'UTC')::date = ${cleanUtcDate}::date
             OR (wk.last_auth_crawled_at AT TIME ZONE 'UTC')::date = ${cleanUtcDate}::date
             OR (wk.last_guest_crawled_at AT TIME ZONE 'UTC')::date = ${cleanUtcDate}::date
             OR (wk.last_crawl_status IN ('soft_blocked', 'partial', 'failed') AND (wk.updated_at AT TIME ZONE 'UTC')::date = ${cleanUtcDate}::date)
           )
        )
        SELECT
          workspace_id,
          MAX(enabled_cookies)::int AS enabled_cookies,
          COUNT(keyword_id)::int AS crawled_keywords_today,
          COUNT(keyword_id) FILTER (WHERE auth_crawled_today = TRUE AND last_crawl_status = 'ok')::int AS clean_auth_keywords_today,
          COUNT(keyword_id) FILTER (WHERE last_crawl_status = 'soft_blocked')::int AS soft_blocked_today,
          COUNT(keyword_id) FILTER (WHERE last_crawl_status = 'partial')::int AS partial_today,
          COUNT(keyword_id) FILTER (WHERE auth_crawled_today IS NOT TRUE)::int AS missing_auth_today,
          COUNT(keyword_id) FILTER (
            WHERE last_crawl_status IN ('soft_blocked', 'partial', 'failed') OR auth_crawled_today IS NOT TRUE
          )::int AS degraded_keywords_today
        FROM today_kw
        GROUP BY workspace_id
        ORDER BY workspace_id ASC;
      `,
      sql`
        SELECT
          COUNT(*)::int AS active_keywords_total,
          COUNT(*) FILTER (WHERE ${completedFreshSql})::int AS active_crawled_today,
          COUNT(*) FILTER (WHERE ${dueSql})::int AS uncrawled_due_today,
          COUNT(*) FILTER (
            WHERE wk.crawl_lease_token IS NOT NULL
          )::int AS stranded_leases_count
        FROM public.workspace_keywords wk
        WHERE wk.is_active = TRUE
          AND (${workspaceId}::int IS NULL OR wk.workspace_id = ${workspaceId}::int)
          AND ${scopeSql};
      `
    ]);

    for (const r of Array.isArray(rows) ? rows : []) {
      const wid = Number(r?.workspace_id);
      const enabledCookies = toNonNegInt(r?.enabled_cookies);
      if (!Number.isInteger(wid) || wid <= 0 || enabledCookies <= 0) continue;
      const crawled = toNonNegInt(r?.crawled_keywords_today);
      const cleanAuth = Math.min(crawled, toNonNegInt(r?.clean_auth_keywords_today));
      const softBlocked = Math.min(crawled, toNonNegInt(r?.soft_blocked_today));
      const partial = Math.min(crawled, toNonNegInt(r?.partial_today));
      const missingAuth = Math.min(crawled, toNonNegInt(r?.missing_auth_today));
      const rawDegraded = r?.degraded_keywords_today !== undefined && r?.degraded_keywords_today !== null
        ? toNonNegInt(r.degraded_keywords_today)
        : Math.max(crawled - cleanAuth, softBlocked, partial, missingAuth);
      const degraded = Math.min(crawled, Math.max(rawDegraded, softBlocked, partial, missingAuth));
      const ratio = crawled > 0 ? roundTo(degraded / crawled, 4) : 0;
      base.cookie_enabled_workspaces += 1;
      base.enabled_cookies += enabledCookies;
      base.crawled_keywords_today += crawled;
      base.clean_auth_keywords_today += cleanAuth;
      base.soft_blocked_today += softBlocked;
      base.partial_today += partial;
      base.missing_auth_today += missingAuth;
      base.degraded_keywords_today += degraded;
      base.workspaces.push({
        workspace_id: wid, enabled_cookies: enabledCookies, crawled_keywords_today: crawled,
        clean_auth_keywords_today: cleanAuth, soft_blocked_today: softBlocked, partial_today: partial,
        missing_auth_today: missingAuth, degraded_keywords_today: degraded, degraded_ratio: ratio
      });
    }
    base.degraded_ratio = base.crawled_keywords_today > 0 ? roundTo(base.degraded_keywords_today / base.crawled_keywords_today, 4) : 0;

    const covRow = Array.isArray(coverageRows) ? coverageRows[0] : null;
    if (covRow && typeof covRow === 'object') {
      const activeTotal = toNonNegInt(covRow.active_keywords_total);
      const activeCrawled = Math.min(activeTotal, toNonNegInt(covRow.active_crawled_today));
      const hasExplicitDue = covRow.uncrawled_due_today !== undefined && covRow.uncrawled_due_today !== null && Number.isFinite(Number(covRow.uncrawled_due_today));
      const uncrawledDue = activeTotal > 0
        ? (hasExplicitDue ? Math.min(activeTotal, toNonNegInt(covRow.uncrawled_due_today)) : Math.max(0, activeTotal - activeCrawled))
        : 0;
      base.active_keywords_total = activeTotal;
      base.active_crawled_today = activeCrawled;
      base.uncrawled_keywords_today = uncrawledDue;
      base.coverage_ratio = activeTotal > 0 ? roundTo(Math.max(0, activeTotal - uncrawledDue) / activeTotal, 4) : 1;
      base.stranded_leases_count = toNonNegInt(covRow.stranded_leases_count);
    }
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1a_auth_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}
