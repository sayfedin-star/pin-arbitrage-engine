/**
 * scripts/lib/retention-pruner-queries.mjs
 *
 * Layer-6a Pure-SQL Policy Loaders & Class B (Workspace-Scoped History) Retention Helpers (`<= 310 NL`, 0 SCCs).
 * Called exclusively by `scripts/lib/retention-pruner.mjs` (Class A in `./retention-pruner-class-a-queries.mjs`,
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
  const wsCol = sql`ksdh.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM keyword_serp_daily_history ksdh
      ${joinSql}
      WHERE ${filterSql}
        AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${daysSql});
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT ksdh.workspace_id, ksdh.keyword_id, ksdh.recorded_date, ksdh.entity_key
      FROM keyword_serp_daily_history ksdh
      ${joinSql}
      WHERE ${filterSql}
        AND ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${daysSql})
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
  const wsCol = sql`ksp.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM keyword_serp_positions ksp
      ${joinSql}
      WHERE ${filterSql}
        AND ksp.is_displaced = TRUE
        AND (
          ksp.displaced_date < NOW() - (${daysSql} * INTERVAL '1 day')
          OR (ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (${daysSql} * INTERVAL '1 day'))
        );
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
      FROM keyword_serp_positions ksp
      ${joinSql}
      WHERE ${filterSql}
        AND ksp.is_displaced = TRUE
        AND (
          ksp.displaced_date < NOW() - (${daysSql} * INTERVAL '1 day')
          OR (ksp.displaced_date IS NULL AND ksp.updated_at < NOW() - (${daysSql} * INTERVAL '1 day'))
        )
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_positions target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.pin_id = d.pin_id
      AND target.is_displaced = TRUE
    RETURNING target.pin_id;
  `;
}

export function deleteDisplacedGuestUnresolvedBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  const wsCol = sql`ksgu.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM keyword_serp_guest_unresolved ksgu
      ${joinSql}
      WHERE ${filterSql}
        AND ksgu.is_displaced = TRUE
        AND (
          ksgu.displaced_date < NOW() - (${daysSql} * INTERVAL '1 day')
          OR (ksgu.displaced_date IS NULL AND ksgu.last_seen_at < NOW() - (${daysSql} * INTERVAL '1 day'))
        );
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT ksgu.workspace_id, ksgu.keyword_id, ksgu.image_signature
      FROM keyword_serp_guest_unresolved ksgu
      ${joinSql}
      WHERE ${filterSql}
        AND ksgu.is_displaced = TRUE
        AND (
          ksgu.displaced_date < NOW() - (${daysSql} * INTERVAL '1 day')
          OR (ksgu.displaced_date IS NULL AND ksgu.last_seen_at < NOW() - (${daysSql} * INTERVAL '1 day'))
        )
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_guest_unresolved target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.image_signature = d.image_signature
      AND target.is_displaced = TRUE
    RETURNING target.image_signature;
  `;
}

export function deleteInactivePromotedPinsBatch(sql, { workspaceId = null, retentionDays = 95, lim = 5000, dryRun = false }) {
  const wsCol = sql`kspp.workspace_id`;
  const joinSql = wsJoinSql(sql, wsCol, workspaceId);
  const filterSql = wsFilterSql(sql, wsCol, workspaceId);
  const daysSql = daysExprSql(sql, workspaceId, retentionDays);
  if (dryRun) {
    return sql`
      SELECT COUNT(*)::int AS cnt
      FROM keyword_serp_promoted_pins kspp
      ${joinSql}
      WHERE ${filterSql}
        AND kspp.is_active_latest = FALSE
        AND kspp.last_seen_at < NOW() - (${daysSql} * INTERVAL '1 day');
    `;
  }
  return sql`
    WITH doomed AS (
      SELECT kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key
      FROM keyword_serp_promoted_pins kspp
      ${joinSql}
      WHERE ${filterSql}
        AND kspp.is_active_latest = FALSE
        AND kspp.last_seen_at < NOW() - (${daysSql} * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_promoted_pins target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.ad_identity_key = d.ad_identity_key
      AND target.is_active_latest = FALSE
    RETURNING target.ad_identity_key;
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
