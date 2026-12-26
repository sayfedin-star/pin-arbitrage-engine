/**
 * scripts/lib/domain-enrich-manifest.mjs
 *
 * Stage-0 snapshot manifest persistence (`trends_cache` with `jsonbParam` OID 3802),
 * deterministic modulo shard slicing, soft wall-clock constant, and pin-backed rollup
 * due probe extracted from `scripts/lib/domain-enrich-runners.mjs` (`<= 240 NL`, 0 SCCs).
 */

import crypto from 'node:crypto';
import { jsonbParam, runInTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from '../../src/domain/pin-intelligence-domain.mjs';
import { parseStrictPositiveInt } from '../../src/lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../src/lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../src/lib/live-pin-sql.mjs';
import { buildNewbornNotDismissedPinSql } from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  creatorNotPersonalStatusSql,
  creatorNotRemoved404StatusSql
} from '../../src/modules/workspaces/entity-status-sql.mjs';
import {
  sqlFrag,
  fragSqlAdapter,
  execComposedSql
} from '../../src/lib/sql-fragments.mjs';

const DOMAIN_MANIFEST_CACHE_KIND = 'domain_enrich_manifest';
const DOMAIN_MANIFEST_COUNTRY = 'GL';
export const DOMAIN_SOFT_WALL_CLOCK_MS = 35 * 60 * 1000;

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const WCTP_K2_CREATOR_FRAG = sqlFrag`(${creatorNotPersonalStatusSql(fragSqlAdapter, 'cp')} AND ${creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp')})`;
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const UMP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const ELIGIBLE_ED_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);

function normalizeDomainList(domains = []) {
  if (!Array.isArray(domains) || domains.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of domains) {
    const dom = normalizeExternalDomain(raw);
    if (!dom || seen.has(dom)) continue;
    seen.add(dom);
    out.push(dom);
  }
  return out;
}

export function buildDomainManifestKey({ mode = 'all', workspaceId = null, folderId = null } = {}) {
  const cleanMode = String(mode || 'all').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'all';
  const scopeTag = folderId ? `f${folderId}` : (workspaceId ? `w${workspaceId}` : 'all');
  const nonce = crypto.randomBytes(6).toString('hex');
  return `domain-manifest:${cleanMode}:${scopeTag}:${Date.now()}:${nonce}`.slice(0, 255);
}

export async function saveDomainManifestSnapshot(sql, {
  key = '', mode = 'all', workspaceId = null, folderId = null,
  whoisDomains = [], adsDomains = [], expectedShards = 1, ttlSeconds = 21600
} = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  const cleanWhois = normalizeDomainList(whoisDomains);
  const cleanAds = normalizeDomainList(adsDomains);
  if (typeof sql !== 'function' || !cleanKey || (cleanWhois.length === 0 && cleanAds.length === 0)) {
    return { saved: false, key: cleanKey, whoisCount: cleanWhois.length, adsCount: cleanAds.length };
  }
  const safeTtl = Math.max(300, Math.min(86400, Math.trunc(Number(ttlSeconds) || 21600)));
  const safeExpectedShards = Math.max(1, Math.trunc(Number(expectedShards) || 1));
  const payload = {
    version: 1,
    mode: String(mode || 'all'),
    workspace_id: parseStrictPositiveInt(workspaceId),
    folder_id: parseStrictPositiveInt(folderId),
    expected_shards: safeExpectedShards,
    completed_shards: {},
    created_at: new Date().toISOString(),
    whois_domains: cleanWhois,
    ads_domains: cleanAds
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (
      ${DOMAIN_MANIFEST_CACHE_KIND}, ${DOMAIN_MANIFEST_COUNTRY}, ${cleanKey},
      ${jsonbParam(sql, payload)}, NOW() + make_interval(secs => ${safeTtl}::double precision), NOW()
    )
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
  `;
  return { saved: true, key: cleanKey, whoisCount: cleanWhois.length, adsCount: cleanAds.length };
}

export async function loadDomainManifestSnapshot(sql, { key = '' } = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return null;
  try {
    const rows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${DOMAIN_MANIFEST_CACHE_KIND}
        AND country = ${DOMAIN_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    const payload = Array.isArray(rows) ? rows[0]?.payload : null;
    if (!payload || typeof payload !== 'object') return null;
    return {
      whoisDomains: normalizeDomainList(payload.whois_domains),
      adsDomains: normalizeDomainList(payload.ads_domains)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

export function sliceDomainsForShard(domains = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(domains) || domains.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? domains.slice() : domains.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

/**
 * Records shard completion on the transient `domain_enrich_manifest` row and deletes it
 * atomically once all shards have finalized (direct DELETE for single-shard runs).
 */
export async function finalizeDomainManifestShard(sql, { key = '', workerIndex = 0, workerTotal = 1 } = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return { deleted: false, doneCount: 0, expectedCount: 0 };
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIdx = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  if (safeTotal <= 1) {
    const del = await sql`
      DELETE FROM trends_cache
      WHERE cache_kind = ${DOMAIN_MANIFEST_CACHE_KIND}
        AND country = ${DOMAIN_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
      RETURNING filter_key;
    `;
    return { deleted: Array.isArray(del) && del.length > 0, doneCount: 1, expectedCount: 1 };
  }
  return await runInTx(sql, async (tx) => {
    const rows = await tx`
      UPDATE trends_cache
      SET payload = (CASE WHEN jsonb_typeof(payload) = 'object' THEN payload ELSE '{}'::jsonb END)
            || jsonb_build_object(
              'completed_shards',
              (CASE WHEN jsonb_typeof(payload->'completed_shards') = 'object' THEN payload->'completed_shards' ELSE '{}'::jsonb END)
                || jsonb_build_object(${String(safeIdx)}::text, TRUE)
            ),
          updated_at = NOW()
      WHERE cache_kind = ${DOMAIN_MANIFEST_CACHE_KIND}
        AND country = ${DOMAIN_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
      RETURNING
        (SELECT COUNT(*)::int FROM jsonb_object_keys(payload->'completed_shards')) AS done_count,
        CASE WHEN (payload->>'expected_shards') ~ '^[1-9][0-9]*$'
          THEN (payload->>'expected_shards')::int
          ELSE ${safeTotal}::int
        END AS expected_count;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { deleted: false, doneCount: 0, expectedCount: safeTotal };
    const doneCount = Math.max(0, Number(row.done_count) || 0);
    const expectedCount = Math.max(1, Number(row.expected_count) || safeTotal);
    let deleted = false;
    if (doneCount >= expectedCount) {
      const del = await tx`
        DELETE FROM trends_cache
        WHERE cache_kind = ${DOMAIN_MANIFEST_CACHE_KIND}
          AND country = ${DOMAIN_MANIFEST_COUNTRY}
          AND filter_key = ${cleanKey}
        RETURNING filter_key;
      `;
      deleted = Array.isArray(del) && del.length > 0;
    }
    return { deleted, doneCount, expectedCount };
  });
}

/**
 * Checks whether any active discovery-pin external domain (`has_pin = TRUE`, strictly
 * excluding pin-less `folder_pinned_domains` and `workspace_watchlist(entity_type='domain')`)
 * is missing or older than 60 minutes in `domain_intelligence_rollup`, matching `probeDomainsDue`.
 */
export async function checkPinBackedRollupDue(sql, { workspaceId = null, folderId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  let surfacePinsFrag;
  if (fid !== null && wid !== null) {
    const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
      fid, wid, surface: 'all', includeRelated: true
    });
    surfacePinsFrag = sqlFrag`
      SELECT ${wid}::int AS workspace_id, cpm.pin_id
      FROM (${k1Union}) cpm
      UNION ALL
      SELECT ww.workspace_id, ww.entity_key AS pin_id
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND ww.added_from_folder_id = ${fid} AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      UNION ALL
      SELECT wctp.workspace_id, wctp.pin_id
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND wctp.source_folder_id = ${fid}
        AND ${WCTP_K2_CREATOR_FRAG} AND ${WCTP_WATCHLIST_GUARD_FRAG}
    `;
  } else {
    const serpOwn = fid !== null
      ? sqlFrag`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ksp.workspace_id AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`
      : sqlFrag`(EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE))`;
    const wnpDismissedGuard = fid !== null
      ? sqlFrag` AND ${buildNewbornNotDismissedPinSql(fragSqlAdapter, { folderId: fid, wnpAlias: 'wnp' })}`
      : sqlFrag``;
    surfacePinsFrag = sqlFrag`
      SELECT ksp.workspace_id, ksp.pin_id
      FROM keyword_serp_positions ksp
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid}) AND ${serpOwn}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      UNION ALL
      SELECT ctp.workspace_id, ctp.pin_id FROM campaign_tracked_pins ctp
      WHERE (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
      UNION ALL
      SELECT wnp.workspace_id, wnp.pin_id FROM workspace_newborn_pins wnp
      WHERE (${wid}::int IS NULL OR wnp.workspace_id = ${wid}) AND wnp.stage <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})${wnpDismissedGuard}
      UNION ALL
      SELECT ww.workspace_id, ww.entity_key AS pin_id FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE (${wid}::int IS NULL OR ww.workspace_id = ${wid}) AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      UNION ALL
      SELECT wctp.workspace_id, wctp.pin_id FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE (${wid}::int IS NULL OR wctp.workspace_id = ${wid}) AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
        AND ${WCTP_K2_CREATOR_FRAG} AND ${WCTP_WATCHLIST_GUARD_FRAG}
    `;
  }
  const queryFrag = sqlFrag`
    WITH surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp_raw.workspace_id, sp_raw.pin_id FROM (${surfacePinsFrag}) sp_raw
    ),
    ext_domains AS (
      SELECT sp.workspace_id, ${UMP_CANON_DOMAIN_FRAG} AS domain, TRUE AS has_pin
      FROM surface_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      GROUP BY 1, 2
    )
    SELECT EXISTS (
      SELECT 1 FROM ext_domains ed
      LEFT JOIN domain_intelligence_rollup dir ON dir.workspace_id = ed.workspace_id AND dir.domain = ed.domain
      WHERE ed.has_pin = TRUE AND ${ELIGIBLE_ED_DOMAIN_FRAG}
        AND (dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes')
    ) AS needs_rollup;
  `;
  const [row] = await execComposedSql(sql, ['', ''], queryFrag);
  return Boolean(row?.needs_rollup);
}
