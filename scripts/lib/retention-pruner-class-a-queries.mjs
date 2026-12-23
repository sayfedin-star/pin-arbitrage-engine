/**
 * scripts/lib/retention-pruner-class-a-queries.mjs
 *
 * Layer-6a Pure-SQL Class A (Ephemeral TTL Caches & Intake Tokens) Retention Helpers (`<= 210 NL`, 0 SCCs).
 * Called exclusively by `scripts/lib/retention-pruner.mjs` on every global sweep regardless of `retention_enabled`.
 */

export function deleteExpiredTrendsCacheBatch(sql, { lim = 5000 }) {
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

export function deleteExpiredUnmappedTaxonomyBatch(sql, { lim = 5000 }) {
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

export function pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim = 5000 }) {
  return sql`
    WITH candidates AS (
      SELECT wk.workspace_id, wk.keyword_id, wk.metadata
      FROM workspace_keywords wk
      WHERE jsonb_typeof(wk.metadata) = 'object'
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

export function pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim = 5000 }) {
  return sql`
    WITH candidates AS (
      SELECT tk.id, tk.metadata, tk.updated_at
      FROM tracked_keywords tk
      WHERE jsonb_typeof(tk.metadata) = 'object'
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
