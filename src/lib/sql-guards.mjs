/**
 * Canonical SQL Campaign-Switch & Shard Pushdown Helpers (SSOT)
 *
 * Evaluates campaign/creator/SERP/newborn/velocity eligibility purely over the 3 typed
 * boolean switches (`serp_crawl_enabled`, `newborn_crawl_enabled`, `velocity_tracking_enabled`)
 * with zero legacy `kf.metadata` JSONB checks, alongside index-friendly `% 20` shard helpers.
 *
 * Supports both live `postgres.js` clients (returning lazy `Query` fragments spliced
 * verbatim by `postgres.js` `fragment()`) and test mock SQL functions (returning
 * `{ __sqlFrag: true, strings, raw, args, toString }`).
 */

const SAFE_ALIAS_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SAFE_COL_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;
const SAFE_SHARD_SALT_RE = /^[a-zA-Z0-9_:-]{1,80}$/;
const ALL_MOD20_BUCKETS = Object.freeze(Array.from({ length: 20 }, (_, i) => i));
const SQL_INSTANCE_TAGS = new WeakMap();
let nextSqlInstanceTag = 1;

/**
 * Assigns a stable monotonic per-process tag to any SQL client handle (live pool or test mock)
 * without retaining strong references (`WeakMap`), isolating in-memory caches across clients.
 */
export function getSqlInstanceTag(sql) {
  if (!sql || (typeof sql !== 'function' && typeof sql !== 'object')) return 0;
  let tag = SQL_INSTANCE_TAGS.get(sql);
  if (!tag) {
    tag = nextSqlInstanceTag++;
    SQL_INSTANCE_TAGS.set(sql, tag);
  }
  return tag;
}

/**
 * Dual-shape zero-parameter raw SQL fragment wrapper compatible with live `postgres.js`
 * (`sql.unsafe(rawSql)`) as well as offline mock SQL harnesses and `sql-readonly.mjs`.
 */
export function makeRawSqlFragment(sql, rawSql) {
  const text = String(rawSql ?? '');
  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(text);
  }
  return {
    __sqlFrag: true,
    __isSqlFragment: true,
    text,
    values: [],
    strings: [text],
    raw: [text],
    args: [],
    toString: () => text
  };
}

export function assertSafeTableAlias(alias = 'kf') {
  const clean = String(alias || '').trim();
  if (!SAFE_ALIAS_RE.test(clean)) {
    throw new TypeError(`Invalid SQL table alias: ${JSON.stringify(alias)}`);
  }
  return clean;
}

export function assertSafeSqlColumn(colExpr) {
  const raw = String(colExpr || '').trim().replace(/::text$/i, '').trim();
  if (!SAFE_COL_RE.test(raw)) {
    throw new TypeError(`Invalid SQL column expression: ${JSON.stringify(colExpr)}`);
  }
  return raw;
}

export function resolveOptionalColumnExpr(rawExpr) {
  if (rawExpr === null || rawExpr === undefined || String(rawExpr).trim() === '') return null;
  return assertSafeSqlColumn(rawExpr);
}

/**
 * Pure SQL predicate string over the 3 typed campaign automation switches:
 * active iff at least one of `serp_crawl_enabled`, `newborn_crawl_enabled`, or
 * `velocity_tracking_enabled` is enabled (each defaults TRUE when NULL).
 */
export function ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(COALESCE(${a}.serp_crawl_enabled, TRUE) = TRUE OR COALESCE(${a}.newborn_crawl_enabled, TRUE) = TRUE OR COALESCE(${a}.velocity_tracking_enabled, TRUE) = TRUE)`;
}

/**
 * Pure SQL predicate string gating creator folder eligibility over the 3 typed
 * campaign automation switches (`serp_crawl_enabled`, `newborn_crawl_enabled`,
 * `velocity_tracking_enabled`).
 */
function ACTIVE_CREATOR_FOLDER_FILTER_SQL(alias = 'kf') {
  return ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(alias);
}

function ACTIVE_SERP_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(COALESCE(${a}.serp_crawl_enabled, TRUE) = TRUE)`;
}

function ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(COALESCE(${a}.newborn_crawl_enabled, TRUE) = TRUE)`;
}

export function isNewbornFolderPaused(folderRow) {
  if (!folderRow || typeof folderRow !== 'object') return false;
  return folderRow.newborn_crawl_enabled === false;
}

function ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(COALESCE(${a}.velocity_tracking_enabled, TRUE) = TRUE)`;
}

export function activeCampaignFolderFilterSql(sql, alias = 'kf') {
  return makeRawSqlFragment(sql, ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(alias));
}

export function activeCreatorFolderFilterSql(sql, alias = 'kf') {
  return makeRawSqlFragment(sql, ACTIVE_CREATOR_FOLDER_FILTER_SQL(alias));
}

export function activeSerpCampaignFilterSql(sql, alias = 'kf') {
  return makeRawSqlFragment(sql, ACTIVE_SERP_CAMPAIGN_FILTER_SQL(alias));
}

export function activeNewbornCampaignFilterSql(sql, alias = 'kf') {
  return makeRawSqlFragment(sql, ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL(alias));
}

export function activeVelocityCampaignFilterSql(sql, alias = 'kf') {
  return makeRawSqlFragment(sql, ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL(alias));
}

/**
 * Canonical SERP Top-N inheritance SQL fragment SSOT (`kfi.serp_top_n -> kf.serp_top_n -> ws.default_serp_top_n -> fallback`).
 */
export function effectiveSerpTopNSql(sql, {
  kfiAlias = null,
  kfAlias = null,
  wsAlias = null,
  fallback = 25
} = {}) {
  const parts = [];
  if (kfiAlias) parts.push(`${assertSafeTableAlias(kfiAlias)}.serp_top_n`);
  if (kfAlias) parts.push(`${assertSafeTableAlias(kfAlias)}.serp_top_n`);
  if (wsAlias) parts.push(`${assertSafeTableAlias(wsAlias)}.default_serp_top_n`);
  if (fallback !== null && fallback !== undefined) {
    const safeFb = Math.max(5, Math.min(50, Math.round(Number(fallback) || 25)));
    parts.push(String(safeFb));
  }
  if (parts.length === 0) return makeRawSqlFragment(sql, '25');
  if (parts.length === 1) return makeRawSqlFragment(sql, parts[0]);
  return makeRawSqlFragment(sql, `COALESCE(${parts.join(', ')})`);
}

/**
 * Pure SQL predicate fragment gating Watchlist creator dispatch/polling across the
 * two independent workspace toggles (`watchlist_daily_metrics_enabled` vs `watchlist_full_sweep_enabled`).
 * Keeps `ww.is_paused = FALSE` bare in caller WHERE clauses for partial-index parity.
 */
export function watchlistCreatorActivePredicateSql(sql, { wwAlias = 'ww', wsAlias = 'ws' } = {}) {
  const ww = assertSafeTableAlias(wwAlias);
  const ws = assertSafeTableAlias(wsAlias);
  return makeRawSqlFragment(
    sql,
    `(
      COALESCE(${ws}.watchlist_daily_metrics_enabled, TRUE) = TRUE
      OR (
        COALESCE(${ws}.watchlist_full_sweep_enabled, TRUE) = TRUE
        AND ${ww}.sweep_mode = 'full_sweep'
        AND (${ww}.last_swept_at IS NULL OR NOW() >= ${ww}.next_sweep_at)
      )
    )`
  );
}

/**
 * Pure SQL predicate fragment guarding `workspace_creator_tracked_pins` rows against:
 * 1. Paused Watchlist creators (`COALESCE(ww.is_paused, FALSE) = TRUE`), AND
 * 2. Watchlist-only creators in workspaces where `watchlist_daily_metrics_enabled = FALSE`
 *    (strictly preserving creators that are ALSO actively tracked by an enabled Campaign folder).
 */
export function TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias = 'wctp', cpAlias = 'cp' } = {}) {
  const wctp = assertSafeTableAlias(wctpAlias);
  const cp = assertSafeTableAlias(cpAlias);
  return `(
      NOT EXISTS (
        SELECT 1
        FROM public.workspace_watchlist ww
        WHERE ww.workspace_id = ${wctp}.workspace_id
          AND ww.entity_type = 'creator'
          AND ww.entity_key = ${cp}.username
          AND COALESCE(ww.is_paused, FALSE) = TRUE
      )
      AND NOT (
        EXISTS (
          SELECT 1
          FROM public.workspace_watchlist ww_dm
          LEFT JOIN public.workspace_settings ws_dm
            ON ws_dm.workspace_id = ww_dm.workspace_id
          WHERE ww_dm.workspace_id = ${wctp}.workspace_id
            AND ww_dm.entity_type = 'creator'
            AND ww_dm.entity_key = ${cp}.username
            AND COALESCE(ws_dm.watchlist_daily_metrics_enabled, TRUE) = FALSE
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci_act
          JOIN public.keyword_folders kf_act
            ON kf_act.id = fci_act.folder_id
           AND kf_act.workspace_id = fci_act.workspace_id
          WHERE fci_act.competitor_id = ${cp}.id
            AND fci_act.workspace_id = ${wctp}.workspace_id
            AND fci_act.is_active = TRUE
            AND ${ACTIVE_CREATOR_FOLDER_FILTER_SQL('kf_act')}
        )
      )
    )`;
}

export function trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias = 'wctp', cpAlias = 'cp' } = {}) {
  return makeRawSqlFragment(sql, TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias, cpAlias }));
}

export function activeScopedKeywordWhereSql(
  sql,
  { workspaceId = null, filterSqlFn = activeCampaignFolderFilterSql, keywordAlias = 'tk' } = {}
) {
  const a = assertSafeTableAlias(keywordAlias);
  const kwIdCol = makeRawSqlFragment(sql, `${a}.id`);
  const campaignFilter = filterSqlFn(sql, 'kf');
  if (workspaceId !== null && workspaceId !== undefined) {
    return sql`(
      EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ${kwIdCol} AND kfi.is_active = TRUE AND kf.workspace_id = ${workspaceId} AND ${campaignFilter})
      OR (
        EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId} AND wk.keyword_id = ${kwIdCol} AND wk.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = ${kwIdCol} AND kfi_any.workspace_id = ${workspaceId})
      )
    )`;
  }
  return sql`(
    EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ${kwIdCol} AND kfi.is_active = TRUE AND ${campaignFilter})
    OR EXISTS (
      SELECT 1 FROM workspace_keywords wk_u
      WHERE wk_u.keyword_id = ${kwIdCol} AND wk_u.is_active = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.keyword_id = ${kwIdCol} AND kfi_u.workspace_id = wk_u.workspace_id)
    )
  )`;
}

/**
 * Generates an index-friendly shard modulo predicate for `colExpr`.
 * - `wTotal <= 1` -> `TRUE` (zero modulo scan overhead)
 * - `wTotal === 20` -> literal `% 20 = wIdx` (hits PG16 `% 20` expression indexes directly)
 * - `2 <= wTotal < 20` -> `% 20 = ANY(buckets::bigint[])` over disjoint buckets `{0..19}`
 *   so dynamic fleets ALWAYS use PG16 `(ABS(hashtext(col::text)::bigint) % 20)` Bitmap Index Scans!
 * - `wTotal > 20` -> parameterized `% ${wTotal} = ${wIdx}`
 */
export function shardModSql(sql, colExpr, workerIndex, workerTotal, options = null) {
  const cleanCol = assertSafeSqlColumn(colExpr);
  const parsedTotal = (typeof workerTotal === 'number' || (typeof workerTotal === 'string' && workerTotal.trim() !== ''))
    ? Number(workerTotal)
    : 1;
  const wTotal = Number.isFinite(parsedTotal) && parsedTotal >= 1 ? Math.floor(parsedTotal) : 1;

  const hasExplicitIndex = workerIndex !== undefined && workerIndex !== null && workerIndex !== '';
  const parsedIdx = (typeof workerIndex === 'number' || (typeof workerIndex === 'string' && workerIndex.trim() !== ''))
    ? Number(workerIndex)
    : NaN;

  if (hasExplicitIndex && (!Number.isFinite(parsedIdx) || !Number.isInteger(parsedIdx) || parsedIdx < 0)) {
    return makeRawSqlFragment(sql, 'FALSE');
  }

  const wIdx = hasExplicitIndex ? parsedIdx : 0;

  if (wTotal <= 1) {
    return wIdx === 0 ? makeRawSqlFragment(sql, 'TRUE') : makeRawSqlFragment(sql, 'FALSE');
  }

  if (wIdx >= wTotal) {
    return makeRawSqlFragment(sql, 'FALSE');
  }

  const rawSalt = typeof options?.shardSalt === 'string' ? options.shardSalt.trim() : '';
  const cleanSalt = rawSalt && SAFE_SHARD_SALT_RE.test(rawSalt) ? rawSalt : '';
  if (cleanSalt) {
    const rawBuckets = Array.isArray(options?.activeBuckets) ? options.activeBuckets : [];
    const validBuckets = Array.from(new Set(
      rawBuckets.map((b) => Number(b)).filter((b) => Number.isInteger(b) && b >= 0 && b < 20)
    )).sort((a, b) => a - b);
    const buckets = validBuckets.length > 0 && validBuckets.length < 20 ? validBuckets : [...ALL_MOD20_BUCKETS];
    if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
      return sql`((ABS(hashtext(${sql.unsafe(cleanCol)}::text)::bigint) % 20) = ANY(${buckets}::bigint[]) AND (ABS(hashtext((${sql.unsafe(cleanCol)}::text || ':' || ${cleanSalt}))::bigint) % ${wTotal}) = ${wIdx})`;
    }
    const s0 = `((ABS(hashtext(${cleanCol}::text)::bigint) % 20) = ANY(`;
    const s1 = `::bigint[]) AND (ABS(hashtext((${cleanCol}::text || ':' || `;
    const s2 = '))::bigint) % ';
    const s3 = ') = ';
    const s4 = ')';
    return {
      __sqlFrag: true,
      strings: [s0, s1, s2, s3, s4],
      raw: [s0, s1, s2, s3, s4],
      args: [buckets, cleanSalt, wTotal, wIdx],
      toString: () => `${s0}[${buckets.join(',')}]${s1}'${cleanSalt}'${s2}${wTotal}${s3}${wIdx}${s4}`
    };
  }

  if (wTotal === 20) {
    if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
      return sql`((ABS(hashtext(${sql.unsafe(cleanCol)}::text)::bigint) % 20) = ${wIdx})`;
    }
    const prefix = `((ABS(hashtext(${cleanCol}::text)::bigint) % 20) = `;
    const suffix = ')';
    return {
      __sqlFrag: true,
      strings: [prefix, suffix],
      raw: [prefix, suffix],
      args: [wIdx],
      toString: () => `${prefix}${wIdx}${suffix}`
    };
  }

  if (wTotal < 20) {
    const buckets = [];
    for (let b = 0; b < 20; b++) {
      if ((b % wTotal) === wIdx) buckets.push(b);
    }
    if (buckets.length === 0) {
      return makeRawSqlFragment(sql, 'FALSE');
    }
    if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
      return sql`((ABS(hashtext(${sql.unsafe(cleanCol)}::text)::bigint) % 20) = ANY(${buckets}::bigint[]))`;
    }
    const prefix = `((ABS(hashtext(${cleanCol}::text)::bigint) % 20) = ANY(`;
    const suffix = '::bigint[]))';
    return {
      __sqlFrag: true,
      strings: [prefix, suffix],
      raw: [prefix, suffix],
      args: [buckets],
      toString: () => `${prefix}[${buckets.join(',')}]${suffix}`
    };
  }

  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    return sql`((ABS(hashtext(${sql.unsafe(cleanCol)}::text)::bigint) % ${wTotal}) = ${wIdx})`;
  }
  const s0 = `((ABS(hashtext(${cleanCol}::text)::bigint) % `;
  const s1 = ') = ';
  const s2 = ')';
  return {
    __sqlFrag: true,
    strings: [s0, s1, s2],
    raw: [s0, s1, s2],
    args: [wTotal, wIdx],
    toString: () => `${s0}${wTotal}${s1}${wIdx}${s2}`
  };
}
