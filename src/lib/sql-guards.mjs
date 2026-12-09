/**
 * Canonical SQL Pause-Guard & Shard Pushdown Helpers (SSOT)
 *
 * Replaces duplicated inline `CASE WHEN jsonb_typeof(kf.metadata)...` pause filters
 * and 3-way `wTotal === 20 / > 1 / === 1` hashtext shard blocks across crawlers,
 * fleet dispatchers, and GitHub workflows.
 *
 * Supports both live `postgres.js` clients (returning lazy `Query` fragments spliced
 * verbatim by `postgres.js` `fragment()`) and test mock SQL functions (returning
 * `{ __sqlFrag: true, strings, raw, args, toString }`).
 */

const SAFE_ALIAS_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SAFE_COL_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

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

function jsonbMetadataFieldExpr(alias, key) {
  return `CASE
    WHEN jsonb_typeof(${alias}.metadata) = 'object' THEN ${alias}.metadata->>'${key}'
    ELSE NULL
  END`;
}

/**
 * Pure SQL predicate string checking all 6 campaign folder pause/block flags:
 * `status` NOT IN ('paused', 'archived'), `pause_crawlers`, `is_crawler_paused`,
 * `crawler_paused`, `block_fleet`, `block_gha_fleet`.
 */
export function ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(
    LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'status')}, 'active')) NOT IN ('paused', 'archived')
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'pause_crawlers')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'is_crawler_paused')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'crawler_paused')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'block_fleet')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'block_gha_fleet')}, 'false')) <> 'true'
  )`;
}

/**
 * Pure SQL predicate string checking creator folder pause/block flags:
 * `status` NOT IN ('paused', 'archived'), `pause_competitors`, `block_fleet`, `block_gha_fleet`.
 */
export function ACTIVE_CREATOR_FOLDER_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(
    LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'status')}, 'active')) NOT IN ('paused', 'archived')
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'pause_competitors')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'block_fleet')}, 'false')) <> 'true'
    AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'block_gha_fleet')}, 'false')) <> 'true'
  )`;
}

export function ACTIVE_SERP_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(${ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(a)} AND COALESCE(${a}.serp_crawl_enabled, TRUE) = TRUE)`;
}

export function ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(${ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(a)} AND COALESCE(${a}.newborn_crawl_enabled, TRUE) = TRUE AND LOWER(COALESCE(${jsonbMetadataFieldExpr(a, 'pause_newborn')}, 'false')) <> 'true')`;
}

export function isCampaignFolderMetadataPaused(metadata) {
  let m = metadata;
  if (typeof m === 'string') {
    try { m = JSON.parse(m); } catch (_) { m = {}; }
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const isTrue = (v) => v === true || String(v || '').trim().toLowerCase() === 'true';
  const status = String(m.status || 'active').trim().toLowerCase();
  return (
    status === 'paused' ||
    status === 'archived' ||
    isTrue(m.pause_crawlers) ||
    isTrue(m.is_crawler_paused) ||
    isTrue(m.crawler_paused) ||
    isTrue(m.block_fleet) ||
    isTrue(m.block_gha_fleet)
  );
}

export function isCreatorFolderMetadataPaused(metadata, { includeCampaignPauseFlags = false } = {}) {
  let m = metadata;
  if (typeof m === 'string') {
    try { m = JSON.parse(m); } catch (_) { m = {}; }
    if (typeof m === 'string') {
      try { m = JSON.parse(m); } catch (_) { m = {}; }
    }
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const isTrue = (v) => v === true || String(v || '').trim().toLowerCase() === 'true';
  const status = String(m.status || 'active').trim().toLowerCase();
  if (status === 'paused' || status === 'archived' || isTrue(m.pause_competitors) || isTrue(m.block_fleet) || isTrue(m.block_gha_fleet)) {
    return true;
  }
  return includeCampaignPauseFlags ? isCampaignFolderMetadataPaused(m) : false;
}

export function isNewbornFolderPaused(folderRow) {
  if (!folderRow || typeof folderRow !== 'object') return false;
  if (folderRow.newborn_crawl_enabled === false) return true;
  let m = folderRow.metadata;
  if (typeof m === 'string') {
    try { m = JSON.parse(m); } catch (_) { m = {}; }
  }
  const pauseNewborn = Boolean(
    m && typeof m === 'object' && (m.pause_newborn === true || String(m.pause_newborn || '').trim().toLowerCase() === 'true')
  );
  return pauseNewborn || isCampaignFolderMetadataPaused(m);
}

export function ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL(alias = 'kf') {
  const a = assertSafeTableAlias(alias);
  return `(${ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(a)} AND COALESCE(${a}.velocity_tracking_enabled, TRUE) = TRUE)`;
}

function makeRawFragment(sql, rawSql) {
  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(rawSql);
  }
  return {
    __sqlFrag: true,
    strings: [rawSql],
    raw: [rawSql],
    args: [],
    toString: () => rawSql
  };
}

export function activeCampaignFolderFilterSql(sql, alias = 'kf') {
  return makeRawFragment(sql, ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL(alias));
}

export function activeCreatorFolderFilterSql(sql, alias = 'kf') {
  return makeRawFragment(sql, ACTIVE_CREATOR_FOLDER_FILTER_SQL(alias));
}

export function activeSerpCampaignFilterSql(sql, alias = 'kf') {
  return makeRawFragment(sql, ACTIVE_SERP_CAMPAIGN_FILTER_SQL(alias));
}

export function activeNewbornCampaignFilterSql(sql, alias = 'kf') {
  return makeRawFragment(sql, ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL(alias));
}

export function activeVelocityCampaignFilterSql(sql, alias = 'kf') {
  return makeRawFragment(sql, ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL(alias));
}

/**
 * Pure SQL predicate fragment gating Watchlist creator dispatch/polling across the
 * two independent workspace toggles (`watchlist_daily_metrics_enabled` vs `watchlist_full_sweep_enabled`).
 * Keeps `ww.is_paused = FALSE` bare in caller WHERE clauses for partial-index parity.
 */
export function watchlistCreatorActivePredicateSql(sql, { wwAlias = 'ww', wsAlias = 'ws' } = {}) {
  const ww = assertSafeTableAlias(wwAlias);
  const ws = assertSafeTableAlias(wsAlias);
  return makeRawFragment(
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
          AND LOWER(ww.entity_key) = LOWER(${cp}.username)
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
            AND LOWER(ww_dm.entity_key) = LOWER(${cp}.username)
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
  return makeRawFragment(sql, TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias, cpAlias }));
}

export function activeScopedKeywordWhereSql(
  sql,
  { workspaceId = null, filterSqlFn = activeCampaignFolderFilterSql, keywordAlias = 'tk' } = {}
) {
  const a = assertSafeTableAlias(keywordAlias);
  const kwIdCol = makeRawFragment(sql, `${a}.id`);
  const campaignFilter = filterSqlFn(sql, 'kf');
  if (workspaceId !== null && workspaceId !== undefined) {
    return sql`(
      EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ${kwIdCol} AND kfi.is_active = TRUE AND kf.workspace_id = ${workspaceId} AND ${campaignFilter})
      OR (
        EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId} AND wk.keyword_id = ${kwIdCol} AND wk.is_active = TRUE)
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id WHERE kfi_any.keyword_id = ${kwIdCol} AND kf_any.workspace_id = ${workspaceId})
      )
    )`;
  }
  return sql`(
    EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ${kwIdCol} AND kfi.is_active = TRUE AND ${campaignFilter})
    OR EXISTS (
      SELECT 1 FROM workspace_keywords wk_u
      WHERE wk_u.keyword_id = ${kwIdCol} AND wk_u.is_active = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id WHERE kfi_u.keyword_id = ${kwIdCol} AND kf_u.workspace_id = wk_u.workspace_id)
    )
  )`;
}

export function serpWorkspaceVelocityLateralSql(
  sql,
  { kspAlias = 'ksp', umpAlias = 'ump', lateralAlias = 'ws_vel', includeCalculatedAlias = false } = {}
) {
  const ksp = assertSafeTableAlias(kspAlias);
  const ump = assertSafeTableAlias(umpAlias);
  const lat = assertSafeTableAlias(lateralAlias);
  const saveVelCase = `CASE WHEN (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date THEN NULL WHEN (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date < (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date THEN ${lat}.daily_save_velocity ELSE ${ump}.daily_save_velocity END`;
  const repinVelCase = `CASE WHEN (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date THEN NULL WHEN (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date < (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date THEN ${lat}.daily_repin_velocity ELSE ${ump}.daily_repin_velocity END`;
  const selectParts = [
    `${saveVelCase} AS daily_save_velocity`,
    ...(includeCalculatedAlias ? [`${saveVelCase} AS calculated_velocity`] : []),
    `${repinVelCase} AS daily_repin_velocity`
  ];
  const lateralSql = `LEFT JOIN LATERAL (
    SELECT
      CASE WHEN COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date) THEN (ARRAY_AGG(pdm.daily_save_velocity ORDER BY pdm.recorded_date DESC))[1] ELSE NULL END AS daily_save_velocity,
      CASE WHEN COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date) THEN (ARRAY_AGG(pdm.daily_repin_velocity ORDER BY pdm.recorded_date DESC))[1] ELSE NULL END AS daily_repin_velocity
    FROM pins_daily_metrics pdm
    WHERE (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date < (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date
      AND (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      AND pdm.pin_id = ${ksp}.pin_id
      AND pdm.recorded_date >= (${ksp}.first_seen_at AT TIME ZONE 'UTC')::date
  ) ${lat} ON TRUE`;
  return { selectColsSql: makeRawFragment(sql, selectParts.join(',\n        ')), joinLateralSql: makeRawFragment(sql, lateralSql) };
}

/**
 * Generates an index-friendly shard modulo predicate for `colExpr`.
 * - `wTotal <= 1` -> `TRUE` (zero modulo scan overhead)
 * - `wTotal === 20` -> literal `% 20 = wIdx` (hits PG16 `% 20` expression indexes directly)
 * - `2 <= wTotal < 20` -> `% 20 = ANY(buckets::bigint[])` over disjoint buckets `{0..19}`
 *   so dynamic fleets ALWAYS use PG16 `(ABS(hashtext(col::text)::bigint) % 20)` Bitmap Index Scans!
 * - `wTotal > 20` -> parameterized `% ${wTotal} = ${wIdx}`
 */
export function shardModSql(sql, colExpr, workerIndex, workerTotal) {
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
    return makeRawFragment(sql, 'FALSE');
  }

  const wIdx = hasExplicitIndex ? parsedIdx : 0;

  if (wTotal <= 1) {
    return wIdx === 0 ? makeRawFragment(sql, 'TRUE') : makeRawFragment(sql, 'FALSE');
  }

  if (wIdx >= wTotal) {
    return makeRawFragment(sql, 'FALSE');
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
      return makeRawFragment(sql, 'FALSE');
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
