/**
 * src/modules/system/retention-pruner-class-a-queries.mjs
 *
 * Layer-4 Pure-SQL Class A (Ephemeral TTL Caches, Intake Tokens & 30d SERP Ephemerals) Retention Helpers.
 * Global caches run on global sweeps; workspace-scoped 30d SERP ephemerals (`kspp`/`ksgu`) run on both
 * global and workspace-scoped sweeps regardless of `retention_enabled`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';

export const EPHEMERAL_SERP_RETENTION_DAYS = 30;
export const DISABLED_PROMOTED_SERP_RETENTION_DAYS = 7;

function resolveOptionalWorkspaceId(workspaceId) {
  if (workspaceId === null || workspaceId === undefined) return null;
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid) {
    throw Object.assign(new Error('Invalid workspaceId for Class A ephemeral retention query.'), {
      status: 400,
      statusCode: 400,
      code: 'BAD_REQUEST'
    });
  }
  return wid;
}

function workspaceDriverSubquerySql(sql, wid) {
  return wid !== null
    ? sql`(SELECT ${wid}::int AS id)`
    : sql`(SELECT id FROM workspaces ORDER BY id ASC)`;
}

export function deleteExpiredTrendsCacheBatch(sql, { lim = 5000, dryRun = false } = {}) {
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM trends_cache tc
      WHERE tc.expires_at <= NOW();
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT tc.cache_kind, tc.country, tc.filter_key
      FROM trends_cache tc
      WHERE tc.expires_at <= NOW()
      LIMIT ${lim}
    )
    DELETE FROM trends_cache target
    USING doomed d
    WHERE target.cache_kind = d.cache_kind
      AND target.country = d.country
      AND target.filter_key = d.filter_key
      AND target.expires_at <= NOW()
    RETURNING target.cache_kind;
  `;
}

export function deleteExpiredUnmappedTaxonomyBatch(sql, { lim = 5000, dryRun = false } = {}) {
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM pinterest_interest_taxonomy pit
      WHERE pit.mapped = FALSE
        AND pit.expires_at <= NOW();
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT pit.country, pit.slug
      FROM pinterest_interest_taxonomy pit
      WHERE pit.mapped = FALSE
        AND pit.expires_at <= NOW()
      LIMIT ${lim}
    )
    DELETE FROM pinterest_interest_taxonomy target
    USING doomed d
    WHERE target.country = d.country
      AND target.slug = d.slug
      AND target.mapped = FALSE
      AND target.expires_at <= NOW()
    RETURNING target.slug;
  `;
}

export function pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim = 5000, dryRun = false } = {}) {
  const predSql = sql`
    jsonb_typeof(wk.metadata) = 'object'
    AND wk.metadata ?| ARRAY['intake_batches', 'intake_batch_id']
    AND (
      (
        jsonb_typeof(wk.metadata->'intake_batches') = 'object'
        AND (
          (SELECT COUNT(*) FROM jsonb_object_keys(wk.metadata->'intake_batches')) > ${maxIntakeBatches}::int
          OR EXISTS (
            SELECT 1
            FROM jsonb_each(wk.metadata->'intake_batches') AS e(k, v)
            WHERE jsonb_typeof(e.v) <> 'object'
               OR CASE
                 WHEN (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                 THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                 ELSE TRUE
               END
          )
        )
      )
      OR (
        wk.metadata ? 'intake_batch_id'
        AND (
          jsonb_typeof(wk.metadata->'intake_batches') <> 'object'
          OR NOT ((wk.metadata->'intake_batches') ? (wk.metadata->>'intake_batch_id'))
        )
        AND wk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
      )
    )
  `;
  if (dryRun) {
    return sql`SELECT COUNT(*)::int AS cnt FROM workspace_keywords wk WHERE ${predSql};`;
  }
  return sql`
    WITH candidates AS (
      SELECT wk.workspace_id, wk.keyword_id, wk.metadata
      FROM workspace_keywords wk
      WHERE ${predSql}
      LIMIT ${lim}
    ),
    recomputed AS (
      SELECT
        c.workspace_id, c.keyword_id, c.metadata,
        COALESCE(
          (
            SELECT jsonb_object_agg(p.k, p.v)
            FROM (
              SELECT e.key AS k, e.value AS v
              FROM jsonb_each(
                CASE WHEN jsonb_typeof(c.metadata->'intake_batches') = 'object' THEN c.metadata->'intake_batches' ELSE '{}'::jsonb END
              ) AS e(key, value)
              WHERE jsonb_typeof(e.value) = 'object'
                AND CASE
                  WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.value->>'created_at')::timestamptz >= NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                  ELSE FALSE
                END
              ORDER BY (
                CASE
                  WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.value->>'created_at')::timestamptz
                  ELSE NULL
                END
              ) DESC NULLS LAST, e.key DESC
              LIMIT ${maxIntakeBatches}
            ) AS p
          ),
          '{}'::jsonb
        ) AS kept_batches
      FROM candidates c
    )
    UPDATE workspace_keywords target
    SET metadata = CASE
          WHEN r.kept_batches = '{}'::jsonb THEN
            (r.metadata - 'intake_batches') - 'intake_batch_id'
          WHEN (r.metadata ? 'intake_batch_id') AND NOT (r.kept_batches ? (r.metadata->>'intake_batch_id')) THEN
            jsonb_set(r.metadata - 'intake_batch_id', '{intake_batches}', r.kept_batches, true)
          ELSE
            jsonb_set(r.metadata, '{intake_batches}', r.kept_batches, true)
        END,
        updated_at = NOW()
    FROM recomputed r
    WHERE target.workspace_id = r.workspace_id
      AND target.keyword_id = r.keyword_id
    RETURNING target.keyword_id;
  `;
}

export function pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim = 5000, dryRun = false } = {}) {
  const predSql = sql`
    jsonb_typeof(tk.metadata) = 'object'
    AND tk.metadata <> '{}'::jsonb
    AND EXISTS (
      SELECT 1
      FROM jsonb_each(tk.metadata) AS e(k, v)
      WHERE e.k ~ '^intake_ws_[1-9][0-9]*$'
        AND (
          CASE
            WHEN jsonb_typeof(e.v) = 'object'
              AND (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
            THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
            ELSE tk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
          END
        )
    )
  `;
  if (dryRun) {
    return sql`SELECT COUNT(*)::int AS cnt FROM tracked_keywords tk WHERE ${predSql};`;
  }
  return sql`
    WITH candidates AS (
      SELECT tk.id, tk.metadata, tk.updated_at
      FROM tracked_keywords tk
      WHERE ${predSql}
      LIMIT ${lim}
    ),
    cleaned AS (
      SELECT
        c.id,
        COALESCE(
          (
            SELECT jsonb_object_agg(e.key, e.value)
            FROM jsonb_each(c.metadata) AS e(key, value)
            WHERE NOT (
              e.key ~ '^intake_ws_[1-9][0-9]*$'
              AND CASE
                WHEN jsonb_typeof(e.value) = 'object'
                  AND (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                THEN (e.value->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                ELSE c.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
              END
            )
          ),
          '{}'::jsonb
        ) AS next_meta
      FROM candidates c
    )
    UPDATE tracked_keywords target
    SET metadata = cl.next_meta,
        updated_at = NOW()
    FROM cleaned cl
    WHERE target.id = cl.id
    RETURNING target.id;
  `;
}

/**
 * Class A unconditional 30-day TTL pruner for displaced `keyword_serp_guest_unresolved` rows.
 * Leads every per-workspace probe with `ksgu.workspace_id = w.id` (`WS1 === WSN`) so PG16
 * hits partial index `idx_ksgu_displaced_retention (workspace_id, displaced_date, last_seen_at)
 * WHERE is_displaced = TRUE` directly with zero full-table scans and zero implicit casts
 * (`displaced_date` and `last_seen_at` are both `TIMESTAMPTZ`).
 */
export function deleteDisplacedGuestUnresolvedBatch(
  sql,
  { workspaceId = null, ttlDays = EPHEMERAL_SERP_RETENTION_DAYS, lim = 5000, dryRun = false } = {}
) {
  const wid = resolveOptionalWorkspaceId(workspaceId);
  const wsDriverSql = workspaceDriverSubquerySql(sql, wid);
  const days = Math.max(1, Math.trunc(Number(ttlDays) || EPHEMERAL_SERP_RETENTION_DAYS));
  if (dryRun) {
    return sql`
      SELECT COALESCE(SUM(d.cnt), 0)::int AS cnt
      FROM ${wsDriverSql} w
      JOIN LATERAL (
        SELECT (
          (
            SELECT COUNT(*)::int
            FROM keyword_serp_guest_unresolved ksgu
            WHERE ksgu.workspace_id = w.id
              AND ksgu.is_displaced = TRUE
              AND ksgu.displaced_date < NOW() - (${days}::int * INTERVAL '1 day')
          )
          +
          (
            SELECT COUNT(*)::int
            FROM keyword_serp_guest_unresolved ksgu
            WHERE ksgu.workspace_id = w.id
              AND ksgu.is_displaced = TRUE
              AND ksgu.displaced_date IS NULL
              AND ksgu.last_seen_at < NOW() - (${days}::int * INTERVAL '1 day')
          )
        ) AS cnt
      ) d ON TRUE;
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT d.workspace_id, d.keyword_id, d.image_signature
      FROM ${wsDriverSql} w
      JOIN LATERAL (
        (
          SELECT ksgu.workspace_id, ksgu.keyword_id, ksgu.image_signature
          FROM keyword_serp_guest_unresolved ksgu
          WHERE ksgu.workspace_id = w.id
            AND ksgu.is_displaced = TRUE
            AND ksgu.displaced_date < NOW() - (${days}::int * INTERVAL '1 day')
          ORDER BY ksgu.displaced_date ASC
          LIMIT ${lim}
        )
        UNION ALL
        (
          SELECT ksgu.workspace_id, ksgu.keyword_id, ksgu.image_signature
          FROM keyword_serp_guest_unresolved ksgu
          WHERE ksgu.workspace_id = w.id
            AND ksgu.is_displaced = TRUE
            AND ksgu.displaced_date IS NULL
            AND ksgu.last_seen_at < NOW() - (${days}::int * INTERVAL '1 day')
          ORDER BY ksgu.last_seen_at ASC
          LIMIT ${lim}
        )
        LIMIT ${lim}
      ) d ON TRUE
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_guest_unresolved target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.image_signature = d.image_signature
      AND target.is_displaced = TRUE
      AND (
        target.displaced_date < NOW() - (${days}::int * INTERVAL '1 day')
        OR (target.displaced_date IS NULL AND target.last_seen_at < NOW() - (${days}::int * INTERVAL '1 day'))
      )
    RETURNING target.image_signature;
  `;
}

/**
 * Class A unconditional TTL pruner for `keyword_serp_promoted_pins` via a disjoint 2-branch `UNION ALL`:
 * - `capture_promoted_ads = TRUE`: preserves 30d TTL (`ttlDays`) on `is_active_latest = FALSE` (`0` active rows touched).
 * - `capture_promoted_ads = FALSE`: enforces 7d TTL (`disabledTtlDays`) across BOTH inactive and active rows.
 */
export function deleteInactivePromotedPinsBatch(
  sql,
  {
    workspaceId = null,
    ttlDays = EPHEMERAL_SERP_RETENTION_DAYS,
    disabledTtlDays = DISABLED_PROMOTED_SERP_RETENTION_DAYS,
    lim = 5000,
    dryRun = false
  } = {}
) {
  const wid = resolveOptionalWorkspaceId(workspaceId);
  const wsDriverSql = workspaceDriverSubquerySql(sql, wid);
  const days = Math.max(1, Math.trunc(Number(ttlDays) || EPHEMERAL_SERP_RETENTION_DAYS));
  const offDays = Math.max(1, Math.trunc(Number(disabledTtlDays) || DISABLED_PROMOTED_SERP_RETENTION_DAYS));
  if (dryRun) {
    return sql`
      SELECT COALESCE(SUM(d.cnt), 0)::int AS cnt
      FROM ${wsDriverSql} w
      LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
      JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt
        FROM (
          (
            SELECT 1
            FROM keyword_serp_promoted_pins kspp
            WHERE kspp.workspace_id = w.id
              AND kspp.is_active_latest = FALSE
              AND kspp.last_seen_at < NOW() - ((CASE WHEN COALESCE(ws.capture_promoted_ads, FALSE) = FALSE THEN ${offDays}::int ELSE ${days}::int END) * INTERVAL '1 day')
          )
          UNION ALL
          (
            SELECT 1
            FROM keyword_serp_promoted_pins kspp
            WHERE kspp.workspace_id = w.id
              AND kspp.is_active_latest = TRUE
              AND COALESCE(ws.capture_promoted_ads, FALSE) = FALSE
              AND kspp.last_seen_at < NOW() - (${offDays}::int * INTERVAL '1 day')
          )
        ) u
      ) d ON TRUE;
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT d.workspace_id, d.keyword_id, d.ad_identity_key,
             COALESCE(ws.capture_promoted_ads, FALSE) = FALSE AS capture_off
      FROM ${wsDriverSql} w
      LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
      JOIN LATERAL (
        (
          SELECT kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key
          FROM keyword_serp_promoted_pins kspp
          WHERE kspp.workspace_id = w.id
            AND kspp.is_active_latest = FALSE
            AND kspp.last_seen_at < NOW() - ((CASE WHEN COALESCE(ws.capture_promoted_ads, FALSE) = FALSE THEN ${offDays}::int ELSE ${days}::int END) * INTERVAL '1 day')
          ORDER BY kspp.last_seen_at ASC
          LIMIT ${lim}
        )
        UNION ALL
        (
          SELECT kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key
          FROM keyword_serp_promoted_pins kspp
          WHERE kspp.workspace_id = w.id
            AND kspp.is_active_latest = TRUE
            AND COALESCE(ws.capture_promoted_ads, FALSE) = FALSE
            AND kspp.last_seen_at < NOW() - (${offDays}::int * INTERVAL '1 day')
          ORDER BY kspp.last_seen_at ASC
          LIMIT ${lim}
        )
        LIMIT ${lim}
      ) d ON TRUE
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_promoted_pins target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.ad_identity_key = d.ad_identity_key
      AND (target.is_active_latest = FALSE OR d.capture_off)
      AND target.last_seen_at < NOW() - ((CASE WHEN d.capture_off THEN ${offDays}::int ELSE ${days}::int END) * INTERVAL '1 day')
    RETURNING target.ad_identity_key;
  `;
}
