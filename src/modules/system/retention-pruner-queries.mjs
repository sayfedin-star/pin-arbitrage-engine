/**
 * src/modules/system/retention-pruner-queries.mjs
 *
 * Layer-4 Pure-SQL Policy Loaders & Class B (Workspace-Scoped History) Retention Helpers (`<= 418 NL`, 0 SCCs).
 * Called exclusively by `src/modules/system/retention-pruner.mjs` (Class A in `./retention-pruner-class-a-queries.mjs`,
 * Class C in `./retention-pruner-pdm-queries.mjs` & `./retention-pruner-shared-queries.mjs`).
 */

export function loadRetentionEnabledWorkspaces(sql) {
  return sql`
    SELECT workspace_id, GREATEST(30, LEAST(3650, COALESCE(retention_days, 95)))::int AS retention_days
    FROM workspace_settings
    WHERE retention_enabled = TRUE
    ORDER BY workspace_id ASC;
  `;
}

export function loadWorkspaceRetentionPolicy(sql, workspaceId) {
  return sql`
    SELECT
      COALESCE(retention_enabled, FALSE) AS retention_enabled,
      GREATEST(30, LEAST(3650, COALESCE(retention_days, 95)))::int AS retention_days
    FROM workspace_settings
    WHERE workspace_id = ${workspaceId}
    LIMIT 1;
  `;
}

function wsJoinSql(sql, wsColSql, workspaceId) {
  return workspaceId !== null
    ? sql``
    : sql`JOIN workspace_settings ws ON ws.workspace_id = ${wsColSql}`;
}

function wsFilterSql(sql, wsColSql, workspaceId) {
  return workspaceId !== null
    ? sql`${wsColSql} = ${workspaceId}`
    : sql`ws.retention_enabled = TRUE`;
}

function daysExprSql(sql, workspaceId, retentionDays) {
  return workspaceId !== null
    ? sql`${retentionDays}::int`
    : sql`GREATEST(30, COALESCE(ws.retention_days, 95))::int`;
}

export function deleteKeywordSerpDailyHistoryBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  if (workspaceId !== null) {
    if (dryRun) {
      return sql`
        SELECT COUNT(*)::int AS cnt
        FROM keyword_serp_daily_history ksdh
        WHERE ksdh.workspace_id = ${workspaceId}
          AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int);
      `;
    }
    return sql`
      WITH doomed AS (
        SELECT ksdh.workspace_id, ksdh.keyword_id, ksdh.recorded_date, ksdh.entity_key
        FROM keyword_serp_daily_history ksdh
        WHERE ksdh.workspace_id = ${workspaceId}
          AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int)
        ORDER BY ksdh.recorded_date ASC
        LIMIT ${lim}
      )
      DELETE FROM keyword_serp_daily_history target
      USING doomed d
      WHERE target.workspace_id = d.workspace_id
        AND target.keyword_id = d.keyword_id
        AND target.recorded_date = d.recorded_date
        AND target.entity_key = d.entity_key
      RETURNING target.keyword_id;
    `;
  }
  if (dryRun) {
    return sql`
      SELECT COALESCE(SUM(d.cnt), 0)::int AS cnt
      FROM workspace_settings ws
      JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt
        FROM keyword_serp_daily_history ksdh
        WHERE ksdh.workspace_id = ws.workspace_id
          AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - GREATEST(30, COALESCE(ws.retention_days, 95))::int)
      ) d ON TRUE
      WHERE ws.retention_enabled = TRUE;
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT d.workspace_id, d.keyword_id, d.recorded_date, d.entity_key
      FROM workspace_settings ws
      JOIN LATERAL (
        SELECT ksdh.workspace_id, ksdh.keyword_id, ksdh.recorded_date, ksdh.entity_key
        FROM keyword_serp_daily_history ksdh
        WHERE ksdh.workspace_id = ws.workspace_id
          AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - GREATEST(30, COALESCE(ws.retention_days, 95))::int)
        ORDER BY ksdh.recorded_date ASC
        LIMIT ${lim}
      ) d ON TRUE
      WHERE ws.retention_enabled = TRUE
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_daily_history target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.recorded_date = d.recorded_date
      AND target.entity_key = d.entity_key
    RETURNING target.keyword_id;
  `;
}

export function deleteStaleKeywordExpansionsBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  const wsCol = sql`ke.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM keyword_expansions ke
      ${joinSql}
      WHERE ${filterSql}
        AND ke.routing_status IN ('suggested', 'dismissed')
        AND ke.updated_at < NOW() - (${daysSql} * INTERVAL '1 day');
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT ke.id
      FROM keyword_expansions ke
      ${joinSql}
      WHERE ${filterSql}
        AND ke.routing_status IN ('suggested', 'dismissed')
        AND ke.updated_at < NOW() - (${daysSql} * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_expansions target
    USING doomed d
    WHERE target.id = d.id
      AND target.routing_status IN ('suggested', 'dismissed')
    RETURNING target.id;
  `;
}

export function deleteDisplacedSerpPositionsBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  if (workspaceId !== null) {
    if (dryRun) {
      return sql`
        SELECT COUNT(*)::int AS cnt
        FROM (
          (
            SELECT 1
            FROM keyword_serp_positions ksp
            WHERE ksp.workspace_id = ${workspaceId}
              AND ksp.is_displaced = TRUE
              AND ksp.displaced_date < NOW() - (${retentionDays}::int * INTERVAL '1 day')
          )
          UNION ALL
          (
            SELECT 1
            FROM keyword_serp_positions ksp
            WHERE ksp.workspace_id = ${workspaceId}
              AND ksp.is_displaced = TRUE
              AND ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (${retentionDays}::int * INTERVAL '1 day')
          )
        ) u;
      `;
    }
    return sql`
      WITH doomed AS (
        (
          SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${workspaceId}
            AND ksp.is_displaced = TRUE
            AND ksp.displaced_date < NOW() - (${retentionDays}::int * INTERVAL '1 day')
          ORDER BY ksp.displaced_date ASC
          LIMIT ${lim}
        )
        UNION ALL
        (
          SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${workspaceId}
            AND ksp.is_displaced = TRUE
            AND ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (${retentionDays}::int * INTERVAL '1 day')
          ORDER BY ksp.updated_at ASC
          LIMIT ${lim}
        )
        LIMIT ${lim}
      )
      DELETE FROM keyword_serp_positions target
      USING doomed d
      WHERE target.workspace_id = d.workspace_id
        AND target.keyword_id = d.keyword_id
        AND target.pin_id = d.pin_id
        AND target.is_displaced = TRUE
        AND (
          target.displaced_date < NOW() - (${retentionDays}::int * INTERVAL '1 day')
          OR (target.displaced_date IS NULL AND target.updated_at < NOW() - (${retentionDays}::int * INTERVAL '1 day'))
        )
      RETURNING target.pin_id;
    `;
  }
  if (dryRun) {
    return sql`
      SELECT COALESCE(SUM(d.cnt), 0)::int AS cnt
      FROM workspace_settings ws
      JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt
        FROM (
          (
            SELECT 1
            FROM keyword_serp_positions ksp
            WHERE ksp.workspace_id = ws.workspace_id
              AND ksp.is_displaced = TRUE
              AND ksp.displaced_date < NOW() - (GREATEST(30, COALESCE(ws.retention_days, 95))::int * INTERVAL '1 day')
          )
          UNION ALL
          (
            SELECT 1
            FROM keyword_serp_positions ksp
            WHERE ksp.workspace_id = ws.workspace_id
              AND ksp.is_displaced = TRUE
              AND ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (GREATEST(30, COALESCE(ws.retention_days, 95))::int * INTERVAL '1 day')
          )
        ) u
      ) d ON TRUE
      WHERE ws.retention_enabled = TRUE;
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT d.workspace_id, d.keyword_id, d.pin_id,
             GREATEST(30, COALESCE(ws.retention_days, 95))::int AS eff_days
      FROM workspace_settings ws
      JOIN LATERAL (
        (
          SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ws.workspace_id
            AND ksp.is_displaced = TRUE
            AND ksp.displaced_date < NOW() - (GREATEST(30, COALESCE(ws.retention_days, 95))::int * INTERVAL '1 day')
          ORDER BY ksp.displaced_date ASC
          LIMIT ${lim}
        )
        UNION ALL
        (
          SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ws.workspace_id
            AND ksp.is_displaced = TRUE
            AND ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (GREATEST(30, COALESCE(ws.retention_days, 95))::int * INTERVAL '1 day')
          ORDER BY ksp.updated_at ASC
          LIMIT ${lim}
        )
        LIMIT ${lim}
      ) d ON TRUE
      WHERE ws.retention_enabled = TRUE
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_positions target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.pin_id = d.pin_id
      AND target.is_displaced = TRUE
      AND (
        target.displaced_date < NOW() - (d.eff_days * INTERVAL '1 day')
        OR (target.displaced_date IS NULL AND target.updated_at < NOW() - (d.eff_days * INTERVAL '1 day'))
      )
    RETURNING target.pin_id;
  `;
}

export function nullifyPrunableNewbornPinLastRunBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  const wsCol = sql`wnp.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM workspace_newborn_pins wnp
      ${joinSql}
      LEFT JOIN newborn_runs nr
        ON nr.id = wnp.last_run_id
       AND nr.workspace_id = wnp.workspace_id
      WHERE ${filterSql}
        AND wnp.last_run_id IS NOT NULL
        AND (
          nr.id IS NULL
          OR (
            nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
            AND nr.started_at < NOW() - (${daysSql} * INTERVAL '1 day')
          )
        );
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT wnp.workspace_id, wnp.pin_id
      FROM workspace_newborn_pins wnp
      ${joinSql}
      LEFT JOIN newborn_runs nr
        ON nr.id = wnp.last_run_id
       AND nr.workspace_id = wnp.workspace_id
      WHERE ${filterSql}
        AND wnp.last_run_id IS NOT NULL
        AND (
          nr.id IS NULL
          OR (
            nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
            AND nr.started_at < NOW() - (${daysSql} * INTERVAL '1 day')
          )
        )
      LIMIT ${lim}
    )
    UPDATE workspace_newborn_pins target
    SET last_run_id = NULL,
        updated_at = NOW()
    FROM doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.pin_id = d.pin_id
      AND target.last_run_id IS NOT NULL
    RETURNING target.pin_id;
  `;
}

export function deleteTerminalNewbornRunsBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  const wsCol = sql`nr.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM newborn_runs nr
      ${joinSql}
      WHERE ${filterSql}
        AND nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
        AND nr.started_at < NOW() - (${daysSql} * INTERVAL '1 day');
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT nr.id
      FROM newborn_runs nr
      ${joinSql}
      WHERE ${filterSql}
        AND nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
        AND nr.started_at < NOW() - (${daysSql} * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM newborn_runs target
    USING doomed d
    WHERE target.id = d.id
    RETURNING target.id;
  `;
}
