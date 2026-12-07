/**
 * src/modules/domains/rollup-workspace-scope.mjs
 *
 * Shared parameterized SQL fragment helpers (`sqlFrag`, `execComposedSql`) and
 * SSOT workspace-scoped domain pin-universe CTE builder (`buildWorkspaceScopedRawOccurrencesSql`).
 *
 * Enforces:
 * - Strict third-party repin exclusion (`COALESCE(ump.is_repin, FALSE) = FALSE`)
 * - Strict full-sweep creator gate (`workspace_watchlist.sweep_mode = 'full_sweep' AND is_paused = FALSE`)
 * - First-class hydrated linkless (`uploaded by user`) attribution (`clean_domain IS NULL AND is_linkless = TRUE AND is_hydrated = TRUE`)
 * - Workspace-anchored daily save velocity (zero Day-1 cross-workspace velocity bleed)
 */

/**
 * Unforgeable module-private Symbol tag for `sqlFrag` containers.
 * Plain objects (`{ __sqlFrag: true, strings: [...] }`) are NEVER spliced as raw SQL —
 * they are always treated as ordinary bound parameters (`$N`).
 */
const SQL_FRAG_SYMBOL = Symbol('pae.sqlFrag');

/**
 * Pure parameterized SQL fragment container tagged with `SQL_FRAG_SYMBOL` that flattens cleanly into
 * a single `TemplateStringsArray` + bound `values` call on both `postgres.js` and unit-test SQL mocks.
 */
export function sqlFrag(strings, ...values) {
  return Object.freeze({
    [SQL_FRAG_SYMBOL]: true,
    strings: Object.freeze(Array.from(strings)),
    values: Object.freeze(values)
  });
}

export function execComposedSql(sql, strings, ...values) {
  const outStrings = [''];
  const outValues = [];
  const appendPart = (strs, vals) => {
    outStrings[outStrings.length - 1] += strs[0];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && v[SQL_FRAG_SYMBOL] === true) {
        appendPart(v.strings, v.values);
        outStrings[outStrings.length - 1] += strs[i + 1];
      } else {
        outValues.push(v);
        outStrings.push(strs[i + 1]);
      }
    }
  };
  appendPart(strings, values);
  const tpl = Object.freeze(Object.assign(outStrings, { raw: [...outStrings] }));
  return sql(tpl, ...outValues);
}

/**
 * Normalizes domain type filter (`'all' | 'external' | 'linkless'`).
 */
export function normalizeDomainType(rawValue) {
  const clean = String(rawValue || 'all').trim().toLowerCase();
  if (clean === 'external' || clean === 'linkless') return clean;
  return 'all';
}

/**
 * Parses an optional positive workspace ID. Returns `null` when omitted/invalid.
 */
export function parseOptionalWorkspaceId(workspaceId) {
  if (workspaceId === null || workspaceId === undefined || workspaceId === '') return null;
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Builds a workspace-anchored daily save velocity SQL expression over `ump` + an anchor timestamp expression.
 */
export function buildWorkspaceVelocityExprSql(anchorExpr) {
  return sqlFrag`
    CASE
      WHEN ${anchorExpr} IS NOT NULL AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date THEN 0::numeric
      WHEN ${anchorExpr} IS NOT NULL
        AND ump.first_discovered_at IS NOT NULL
        AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date THEN
        COALESCE(
          (
            SELECT CASE
              WHEN (
                SELECT COUNT(DISTINCT pdm_c.recorded_date)
                FROM pins_daily_metrics pdm_c
                WHERE pdm_c.pin_id = ump.pin_id
                  AND pdm_c.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              ) >= 2 THEN
                ROUND(
                  GREATEST(0, COALESCE(ump.save_count, 0) - pdm_a.save_count)::numeric
                  / GREATEST(1, EXTRACT(EPOCH FROM (COALESCE(ump.last_scraped_at, NOW()) - (pdm_a.recorded_date::timestamp AT TIME ZONE 'UTC'))) / 86400.0),
                  2
                )
              ELSE 0::numeric
            END
            FROM pins_daily_metrics pdm_a
            WHERE pdm_a.pin_id = ump.pin_id
              AND pdm_a.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_a.save_count IS NOT NULL
            ORDER BY pdm_a.recorded_date ASC
            LIMIT 1
          ),
          0::numeric
        )
      ELSE COALESCE(ump.daily_save_velocity, 0)::numeric
    END
  `;
}

/**
 * Builds a workspace-anchored daily repin velocity SQL expression over `ump` + an anchor timestamp expression.
 */
export function buildWorkspaceRepinVelocityExprSql(anchorExpr) {
  return sqlFrag`
    CASE
      WHEN ${anchorExpr} IS NOT NULL AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date THEN 0::numeric
      WHEN ${anchorExpr} IS NOT NULL
        AND ump.first_discovered_at IS NOT NULL
        AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date THEN
        COALESCE(
          (
            SELECT CASE
              WHEN (
                SELECT COUNT(DISTINCT pdm_c.recorded_date)
                FROM pins_daily_metrics pdm_c
                WHERE pdm_c.pin_id = ump.pin_id
                  AND pdm_c.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              ) >= 2 THEN
                ROUND(
                  GREATEST(0, COALESCE(ump.repin_count, 0) - pdm_r.repin_count)::numeric
                  / GREATEST(1, EXTRACT(EPOCH FROM (COALESCE(ump.last_scraped_at, NOW()) - (pdm_r.recorded_date::timestamp AT TIME ZONE 'UTC'))) / 86400.0),
                  2
                )
              ELSE 0::numeric
            END
            FROM pins_daily_metrics pdm_r
            WHERE pdm_r.pin_id = ump.pin_id
              AND pdm_r.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_r.repin_count IS NOT NULL
            ORDER BY pdm_r.recorded_date ASC
            LIMIT 1
          ),
          0::numeric
        )
      ELSE COALESCE(ump.daily_repin_velocity, 0)::numeric
    END
  `;
}

/**
 * Builds a workspace-anchored rolling delta/gain SQL expression (`delta_saves_24h`, `delta_repins_24h`,
 * `gains_5d..15d`) suppressing pre-anchor values when elapsed days < `minDays` or fewer than 2
 * post-anchor `pins_daily_metrics` snapshots exist on a pre-existing shared pin.
 */
export function buildWorkspaceDeltaMetricExprSql(anchorExpr, rawColFrag, minDays = 1) {
  const safeMinDays = Math.max(1, Math.round(Number(minDays) || 1));
  return sqlFrag`
    CASE
      WHEN ${anchorExpr} IS NOT NULL
        AND ((NOW() AT TIME ZONE 'UTC')::date - ((${anchorExpr}) AT TIME ZONE 'UTC')::date) < ${safeMinDays}::int THEN 0::bigint
      WHEN ${anchorExpr} IS NOT NULL
        AND ump.first_discovered_at IS NOT NULL
        AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date
        AND (
          SELECT COUNT(DISTINCT pdm_w.recorded_date)
          FROM pins_daily_metrics pdm_w
          WHERE pdm_w.pin_id = ump.pin_id
            AND pdm_w.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
        ) < 2 THEN 0::bigint
      ELSE COALESCE(${rawColFrag}, 0)::bigint
    END
  `;
}

function buildProjectedPinSelectSql(scopedSubquery, { keywordIdExpr, whereTailSql }) {
  const velocityExpr = buildWorkspaceVelocityExprSql(sqlFrag`scoped.ws_anchor_ts`);
  return sqlFrag`
    SELECT
      CASE
        WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
        WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
        ELSE NULL
      END AS clean_domain,
      scoped.pin_id,
      ${keywordIdExpr} AS keyword_id,
      scoped.active_rank,
      scoped.is_displaced,
      ump.save_count::bigint AS saves,
      ump.repin_count::bigint AS repins,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
      ${velocityExpr} AS velocity,
      LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username,
      COALESCE(NULLIF(REGEXP_REPLACE(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(ump.destination_url, '')), '^(https?://)?(www\\.)?[^/]+', ''), '[?#].*$', '')), '/+$', ''), ''), '/') AS url_slug,
      scoped.is_serp_ranked,
      scoped.is_tracked,
      scoped.is_catalog_pin,
      COALESCE(NULLIF(TRIM(ump.image_signature), ''), scoped.pin_id) AS creative_signature
    FROM (
      ${scopedSubquery}
    ) scoped
    JOIN universal_master_pins ump ON ump.pin_id = scoped.pin_id
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      ${whereTailSql}
  `;
}

/**
 * Builds the `raw_occurrences` CTE body for workspace-isolated domain aggregation.
 */
export function buildWorkspaceScopedRawOccurrencesSql({ wid, fId = null, kId = null, pillar = 'all' }) {
  if (kId !== null) {
    const scopedSubquery = sqlFrag`
      SELECT
        ksp.pin_id,
        ksp.keyword_id,
        CASE
          WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END AS active_rank,
        COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
        TRUE AS is_serp_ranked,
        FALSE AS is_tracked,
        FALSE AS is_catalog_pin,
        ksp.first_seen_at AS ws_anchor_ts
      FROM keyword_serp_positions ksp
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ksp.keyword_id = ${kId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
    `;
    return buildProjectedPinSelectSql(scopedSubquery, {
      keywordIdExpr: sqlFrag`scoped.keyword_id`,
      whereTailSql: sqlFrag`
        AND (${pillar} IN ('all', 'serp', 'competitors', 'displaced'))
        AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
        AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
      `
    });
  }

  if (fId !== null) {
    const scopedSubquery = sqlFrag`
      SELECT
        combined.pin_id,
        MIN(combined.active_rank) AS active_rank,
        BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
        BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
        BOOL_OR(combined.is_tracked) AS is_tracked,
        BOOL_OR(combined.is_catalog_pin) AS is_catalog_pin,
        MIN(combined.entry_ts) AS ws_anchor_ts
      FROM (
        SELECT
          ksp.pin_id,
          CASE
            WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
            ELSE NULL
          END AS active_rank,
          COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
          TRUE AS is_serp_ranked,
          FALSE AS is_tracked,
          FALSE AS is_catalog_pin,
          ksp.first_seen_at AS entry_ts
        FROM keyword_serp_positions ksp
        WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
          AND ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId})
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id
              AND kip.keyword_id = ksp.keyword_id
              AND kip.pin_id = ksp.pin_id
          )
        UNION ALL
        SELECT ctp.pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, ctp.added_at
        FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${fId}
          AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
          AND ctp.is_active = TRUE
          AND ${pillar} NOT IN ('serp', 'displaced')
        UNION ALL
        SELECT wnp.pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, wnp.first_seen_at
        FROM workspace_newborn_pins wnp
        WHERE wnp.folder_id = ${fId}
          AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
          AND wnp.stage <> 'discarded'
          AND ${pillar} NOT IN ('serp', 'displaced')
        UNION ALL
        SELECT cbp.pin_id, NULL::int, FALSE, FALSE, FALSE, TRUE, ww_fs.created_at
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN workspace_watchlist ww_fs
          ON ww_fs.workspace_id = fci.workspace_id
         AND ww_fs.entity_type = 'creator'
         AND ww_fs.sweep_mode = 'full_sweep'
         AND ww_fs.is_paused = FALSE
         AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
        WHERE fci.folder_id = ${fId}
          AND fci.is_active = TRUE
          AND (${wid}::int IS NULL OR fci.workspace_id = ${wid})
          AND ${pillar} NOT IN ('serp', 'displaced')
      ) combined
      GROUP BY combined.pin_id
    `;
    return buildProjectedPinSelectSql(scopedSubquery, {
      keywordIdExpr: sqlFrag`NULL::int`,
      whereTailSql: sqlFrag`
        AND (${pillar} IN ('all', 'serp', 'competitors', 'archive', 'displaced'))
        AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
        AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
        AND (${pillar} <> 'competitors' OR scoped.is_catalog_pin = TRUE)
      `
    });
  }

  const scopedSubquery = sqlFrag`
    SELECT
      combined.pin_id,
      MIN(combined.active_rank) AS active_rank,
      BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
      BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
      BOOL_OR(combined.is_tracked) AS is_tracked,
      BOOL_OR(combined.is_catalog_pin) AS is_catalog_pin,
      MIN(combined.entry_ts) AS ws_anchor_ts
    FROM (
      SELECT
        ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END AS active_rank,
        COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
        TRUE AS is_serp_ranked,
        FALSE AS is_tracked,
        FALSE AS is_catalog_pin,
        ksp.first_seen_at AS entry_ts
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid}
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid}
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, ctp.added_at
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION ALL
      SELECT wnp.pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, wnp.first_seen_at
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION ALL
      SELECT wctp.pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, wctp.enrolled_at
      FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
      UNION ALL
      SELECT ww.entity_key AS pin_id, NULL::int, FALSE, FALSE, TRUE, FALSE, ww.created_at
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
      UNION ALL
      SELECT cbp.pin_id, NULL::int, FALSE, FALSE, FALSE, TRUE, ww_fs.created_at
      FROM workspace_watchlist ww_fs
      JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      WHERE ww_fs.workspace_id = ${wid}
        AND ww_fs.entity_type = 'creator'
        AND ww_fs.sweep_mode = 'full_sweep'
        AND ww_fs.is_paused = FALSE
    ) combined
    GROUP BY combined.pin_id
  `;

  return buildProjectedPinSelectSql(scopedSubquery, {
    keywordIdExpr: sqlFrag`NULL::int`,
    whereTailSql: sqlFrag`
      AND (${pillar} IN ('all', 'serp', 'competitors', 'archive', 'displaced'))
      AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
      AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
      AND (${pillar} <> 'competitors' OR scoped.is_catalog_pin = TRUE)
    `
  });
}
