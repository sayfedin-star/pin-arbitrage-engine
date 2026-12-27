/**
 * src/modules/domains/domain-official-owners-cache.mjs
 *
 * Workspace Verified Domain Owner Materialization, `< 0.1 ms` `trends_cache` Store &
 * Lazy Cold-Cache Self-Warming (`< 360 LOC`, 0 SCCs).
 *
 * Zero-DDL persistence in `public.trends_cache`:
 * - Composite PK: `(cache_kind = 'ws_domain_owners', country = 'GL', filter_key = String(workspaceId))`
 * - `expires_at = NOW() + INTERVAL '30 days'`
 * - `payload`: `{ by_domain, by_creator, updated_at }`
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSqlExpr
} from '../../domain/pin-intelligence-domain.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { sqlFrag } from '../../lib/sql-fragments.mjs';
import { buildWorkspaceAdmittedPinsCtesSql } from './workspace-domain-pins-sql.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  parseJsonObjectSafe,
  parseJsonArraySafe,
  normalizeProfileVerifiedCandidate,
  buildWorkspaceDomainOwnersPayload,
  resolveDomainOwnerFields,
  prioritizeSampleAccounts
} from './domain-official-owners-pure.mjs';

export {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  resolveDomainOwnerFields,
  prioritizeSampleAccounts
};

const CP_VERIFIED_DOMAIN_EXPR = `LEFT(${canonicalExternalDomainSqlExpr('cp.website_url')}, 255)`;
const CP_CANON_DOMAIN_FRAG = sqlFrag([CP_VERIFIED_DOMAIN_EXPR]);
const OWNER_UPDATE_BATCH_SIZE = 500;
const inflightWarmByWorkspace = new Map();

/**
 * Composable SQL CTE fragment collecting pin-level `domain_official_user` and verified
 * `competitor_profiles` signals with zero redundant scans and zero shared-host literals.
 * Supports both rollup refresh (`sourceCteName: 'enriched'`) and dynamic scoped live reads (`'domain_agg'`).
 */
export function buildRollupOwnerSignalsCtesFrag({ sourceCteName = 'enriched' } = {}) {
  const targetCte = sourceCteName === 'domain_agg' ? sqlFrag`domain_agg` : sqlFrag`enriched`;
  return sqlFrag`
    pin_official_agg AS (
      SELECT
        dp.clean_domain AS domain,
        jsonb_agg(DISTINCT ump.metadata->'domain_official_user') AS pin_official_users
      FROM deduped_pins dp
      JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
      WHERE COALESCE(dp.is_linkless, FALSE) = FALSE
        AND dp.clean_domain IS NOT NULL
        AND dp.clean_domain <> ''
        AND ump.domain_official_username IS NOT NULL
        AND jsonb_typeof(ump.metadata->'domain_official_user') = 'object'
        AND NULLIF(BTRIM(ump.metadata->'domain_official_user'->>'username'), '') IS NOT NULL
      GROUP BY dp.clean_domain
    ),
    profile_verified_agg AS (
      SELECT
        e2.domain,
        jsonb_agg(
          jsonb_build_object(
            'username', cp.username,
            'display_name', cp.display_name,
            'website_url', cp.website_url,
            'follower_count', cp.follower_count,
            'metadata', cp.metadata
          )
        ) AS profile_verified_owners
      FROM competitor_profiles cp
      JOIN (SELECT DISTINCT domain FROM ${targetCte} WHERE domain IS NOT NULL AND domain <> '') e2
        ON ${CP_CANON_DOMAIN_FRAG} = e2.domain
      WHERE cp.profile_status = 'active'
        AND cp.deleted_at IS NULL
        AND cp.metadata->'domain_verified' = 'true'::jsonb
      GROUP BY e2.domain
    )
  `;
}

/**
 * Persists materialized workspace-scoped `ws_domain_owners` into `public.trends_cache` (sole SSOT,
 * using `jsonbParam`) and prioritizes verified non-shared owners at index `0` of
 * `domain_intelligence_rollup.sample_accounts` without writing workspace claims to global `competitor_profiles`.
 */
export async function persistWorkspaceDomainOwnersTx(execSql, workspaceId, rollupRows = [], {
  referenceTime = new Date().toISOString()
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  if (!wid || !Array.isArray(rollupRows) || rollupRows.length === 0) {
    return { by_domain: {}, by_creator: {}, updated_at: referenceTime };
  }

  const domains = [];
  const pinOfficialRows = [];
  const profileVerifiedRows = [];
  for (const r of rollupRows) {
    const dom = String(r?.domain || '').trim().toLowerCase();
    if (!dom) continue;
    domains.push(dom);
    for (const u of parseJsonArraySafe(r.pin_official_users)) {
      pinOfficialRows.push({ domain: dom, official_user: u });
    }
    for (const p of parseJsonArraySafe(r.profile_verified_owners)) {
      profileVerifiedRows.push(p);
    }
  }

  const payload = buildWorkspaceDomainOwnersPayload({
    domains,
    pinOfficialRows,
    profileVerifiedRows,
    updatedAt: referenceTime
  });

  await execSql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (
      ${WS_DOMAIN_OWNERS_CACHE_KIND},
      ${WS_DOMAIN_OWNERS_COUNTRY},
      ${String(wid)},
      ${jsonbParam(execSql, payload)},
      NOW() + INTERVAL '30 days',
      NOW()
    )
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;

  const ownerPairs = Object.entries(payload.by_domain)
    .map(([domain, info]) => ({ domain, owner_username: info.username }))
    .sort((a, b) => a.domain.localeCompare(b.domain));

  for (let i = 0; i < ownerPairs.length; i += OWNER_UPDATE_BATCH_SIZE) {
    const chunk = ownerPairs.slice(i, i + OWNER_UPDATE_BATCH_SIZE);
    await execSql`
      UPDATE domain_intelligence_rollup dir
      SET sample_accounts = (
        SELECT COALESCE(jsonb_agg(acct ORDER BY ord), '[]'::jsonb)
        FROM (
          SELECT acct, MIN(ord) AS ord
          FROM (
            SELECT x.owner_username AS acct, 0 AS ord
            UNION ALL
            SELECT LOWER(BTRIM(elem)) AS acct, idx::int AS ord
            FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(dir.sample_accounts) = 'array' THEN dir.sample_accounts ELSE '[]'::jsonb END
            ) WITH ORDINALITY AS t(elem, idx)
            WHERE NULLIF(BTRIM(elem), '') IS NOT NULL
          ) combined
          GROUP BY acct
          ORDER BY MIN(ord) ASC
          LIMIT 5
        ) ranked
      )
      FROM jsonb_to_recordset(${jsonbParam(execSql, chunk)}) AS x(domain text, owner_username text)
      WHERE dir.workspace_id = ${wid}
        AND dir.domain = x.domain
        AND COALESCE(dir.sample_accounts->>0, '') IS DISTINCT FROM x.owner_username;
    `;
  }

  return payload;
}

/**
 * Lazily self-warms & persists the 30-day workspace `ws_domain_owners` cache on demand
 * when missing or expired during fast-rollup leaderboard, dynamic scoped live reads, or deep dossier reads.
 * Deduplicated in-flight per workspace so concurrent cold reads never stampede.
 */
export async function warmWorkspaceDomainOwnersCache(sql, workspaceId, {
  referenceTime = new Date().toISOString()
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const empty = { warmed: false, payload: { by_domain: {}, by_creator: {}, updated_at: referenceTime } };
  if (typeof sql !== 'function' || !wid) return empty;

  let inflight = inflightWarmByWorkspace.get(wid);
  if (!inflight) {
    inflight = (async () => {
      const admittedCtes = buildWorkspaceAdmittedPinsCtesSql(sql, wid);
      const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
      const cpDomSql = makeRawSqlFragment(sql, CP_VERIFIED_DOMAIN_EXPR);
      const signalRows = await sql`
        WITH ${admittedCtes},
        ws_rollup_domains AS (
          SELECT DISTINCT r.domain AS domain
          FROM domain_intelligence_rollup r
          WHERE r.workspace_id = ${wid}
        ),
        ws_admitted_ext_pins AS MATERIALIZED (
          SELECT
            ump.clean_domain AS domain,
            CASE
              WHEN ump.domain_official_username IS NOT NULL THEN ump.metadata->'domain_official_user'
              ELSE NULL::jsonb
            END AS official_user
          FROM ws_admitted_pins wap
          JOIN universal_master_pins ump ON ump.pin_id = wap.pin_id
          WHERE ${livePinSql}
            AND ump.deleted_at IS NULL
            AND COALESCE(ump.is_linkless, FALSE) = FALSE
            AND ump.clean_domain IS NOT NULL
            AND ump.clean_domain <> ''
        ),
        ws_pin_official AS (
          SELECT
            domain,
            jsonb_agg(DISTINCT official_user) AS pin_official_users
          FROM ws_admitted_ext_pins
          WHERE domain IS NOT NULL
            AND domain <> ''
            AND official_user IS NOT NULL
            AND jsonb_typeof(official_user) = 'object'
            AND NULLIF(BTRIM(official_user->>'username'), '') IS NOT NULL
          GROUP BY domain
        ),
        ws_all_domains AS (
          SELECT domain FROM ws_rollup_domains
          UNION
          SELECT DISTINCT domain FROM ws_admitted_ext_pins WHERE domain IS NOT NULL AND domain <> ''
        ),
        ws_profile_verified AS (
          SELECT
            wd.domain,
            jsonb_agg(
              jsonb_build_object(
                'username', cp.username,
                'display_name', cp.display_name,
                'website_url', cp.website_url,
                'follower_count', cp.follower_count,
                'metadata', cp.metadata
              )
            ) AS profile_verified_owners
          FROM competitor_profiles cp
          JOIN (SELECT DISTINCT domain FROM ws_all_domains WHERE domain IS NOT NULL AND domain <> '') wd
            ON ${cpDomSql} = wd.domain
          WHERE cp.profile_status = 'active'
            AND cp.deleted_at IS NULL
            AND cp.metadata->'domain_verified' = 'true'::jsonb
          GROUP BY wd.domain
        )
        SELECT
          d.domain,
          COALESCE(po.pin_official_users, '[]'::jsonb) AS pin_official_users,
          COALESCE(pv.profile_verified_owners, '[]'::jsonb) AS profile_verified_owners
        FROM ws_all_domains d
        LEFT JOIN ws_pin_official po ON po.domain = d.domain
        LEFT JOIN ws_profile_verified pv ON pv.domain = d.domain
        WHERE d.domain IS NOT NULL AND d.domain <> ''
        ORDER BY d.domain ASC;
      `;

      const validRows = Array.isArray(signalRows)
        ? signalRows.filter((r) => String(r?.domain || '').trim() !== '')
        : [];
      if (validRows.length === 0) return empty;
      const payload = typeof sql.begin === 'function'
        ? await sql.begin((tx) => persistWorkspaceDomainOwnersTx(tx, wid, validRows, { referenceTime }))
        : await persistWorkspaceDomainOwnersTx(sql, wid, validRows, { referenceTime });
      return { warmed: true, payload };
    })().finally(() => {
      inflightWarmByWorkspace.delete(wid);
    });
    inflightWarmByWorkspace.set(wid, inflight);
  }

  try {
    return await inflight;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return empty;
  }
}

/**
 * Fast `< 0.1 ms` PK lookup of `ws_domain_owners` (`trends_cache`) + verified `competitor_profiles`
 * for a single domain dossier, lazily self-warming & persisting the 30-day cache on cold miss.
 * Immediately short-circuits with 0 DB calls on organic/shared hosts.
 */
export async function readDossierDomainOwnerSignals(sql, {
  workspaceId = null,
  cleanDomain = '',
  guardQueryTimeout = null
} = {}) {
  const dom = normalizeExternalDomain(cleanDomain);
  if (!dom || isSharedMultiTenantHost(dom)) {
    return { cachedOwnerEntry: null, profileVerifiedOwners: [] };
  }
  const wid = parseOptionalWorkspaceId(workspaceId);

  const [cacheRows, profileRows] = await Promise.all([
    wid !== null
      ? sql`
          SELECT
            (payload IS NOT NULL) AS cache_hit,
            payload->'by_domain'->${dom} AS owner_entry
          FROM trends_cache
          WHERE cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
            AND country = ${WS_DOMAIN_OWNERS_COUNTRY}
            AND filter_key = ${String(wid)}
            AND expires_at > NOW()
          LIMIT 1;
        `.catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'ws_domain_owners_cache');
          throw err;
        })
      : Promise.resolve([]),
    sql`
      SELECT
        cp.username,
        cp.display_name,
        cp.website_url,
        cp.follower_count,
        cp.metadata
      FROM competitor_profiles cp
      WHERE cp.profile_status = 'active'
        AND cp.deleted_at IS NULL
        AND cp.metadata->'domain_verified' = 'true'::jsonb
        AND ${makeRawSqlFragment(sql, CP_VERIFIED_DOMAIN_EXPR)} = ${dom}
      ORDER BY cp.follower_count DESC NULLS LAST, cp.id ASC
      LIMIT 5;
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'domain_verified_profiles');
      throw err;
    })
  ]);

  let cachedOwnerEntry = parseJsonObjectSafe(cacheRows?.[0]?.owner_entry ?? null);
  const cacheMissed = wid !== null && (!Array.isArray(cacheRows) || cacheRows.length === 0);
  if (cacheMissed) {
    const warmed = await warmWorkspaceDomainOwnersCache(sql, wid).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'ws_domain_owners_warm');
      throw err;
    });
    if (warmed?.warmed && warmed.payload?.by_domain?.[dom]) {
      cachedOwnerEntry = parseJsonObjectSafe(warmed.payload.by_domain[dom]);
    }
  }

  const profileVerifiedOwners = (Array.isArray(profileRows) ? profileRows : [])
    .map((r) => normalizeProfileVerifiedCandidate(r)?.entry)
    .filter(Boolean);

  return { cachedOwnerEntry, profileVerifiedOwners };
}
