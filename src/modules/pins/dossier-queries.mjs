/**
 * src/modules/pins/dossier-queries.mjs
 *
 * Pure read-only SQL loaders for Pin Dossiers and Historical Trajectories
 * across `universal_master_pins`, `pins_daily_metrics`, `keyword_serp_positions`,
 * `competitor_profiles`, `campaign_tracked_pins`, `workspace_newborn_pins`,
 * `workspace_creator_tracked_pins`, and `workspace_watchlist`.
 */

export async function loadRawPinDossierRows(sql, cleanPinId, snapshotLimit = 30, workspaceId = null) {
  const effectiveSnapLimit = Math.max(1, Math.min(Number(snapshotLimit) || 30, 365));
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let dbError = null;
  const captureDbErr = (err) => {
    if (!dbError && err) dbError = err;
  };

  const effectiveWatchlistWid = cleanWid || 1;
  const [
    pinRows, trajectoryRows, serpRows, creatorRows,
    trackedCampaignRows, newbornRows, watchlistRows, creatorTrackedRows
  ] = await Promise.all([
    sql`
      SELECT
        pin_id, creator_username, pinner_username, origin_creator_username,
        board_id, board_name, board_slug, board_url, board_order_modified_at,
        title, domain, clean_domain, destination_url, is_linkless,
        image_url, description, alt_text, dominant_color, visual_annotations, created_at_pinterest,
        first_discovered_pillar, first_discovered_at, first_discovered_at AS first_saved_at,
        last_scraped_at, last_scraped_at AS last_resaved_at, updated_at,
        save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_5d, gains_7d, gains_10d, gains_15d,
        is_product, is_video, is_carousel, has_ai_disclosure, creation_method, upload_provenance,
        image_signature, seo_noindex_reason, is_repin, canonical_pin_id, root_pin_id, root_age_verified,
        COALESCE(metadata, '{}'::jsonb) AS metadata
      FROM universal_master_pins
      WHERE pin_id = ${cleanPinId}
      LIMIT 1;
    `.catch((err) => { captureDbErr(err); return []; }),
    sql`
      SELECT
        pin_id, recorded_date::text AS snapshot_date, is_hydrated,
        save_count, repin_count, comment_count, share_count, reaction_count,
        daily_save_velocity, daily_repin_velocity, updated_at
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanPinId}
      ORDER BY recorded_date DESC
      LIMIT ${effectiveSnapLimit};
    `.catch((err) => { captureDbErr(err); return []; }),
    sql`
      SELECT
        ksp.keyword_id,
        tk.keyword AS keyword_name,
        ksp.rank_position,
        ksp.prev_rank_position,
        ksp.is_displaced,
        ksp.last_known_rank,
        ksp.displaced_date,
        ksp.vacuum_opportunity_score,
        '{}'::jsonb AS metadata,
        COALESCE(ksp.crawled_at, ksp.updated_at) AS crawled_at,
        ksp.updated_at
      FROM keyword_serp_positions ksp
      LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND (${cleanWid}::int IS NULL OR EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ksp.keyword_id
            AND kfi.workspace_id = ${cleanWid}
            AND kf.workspace_id = ${cleanWid}
        ) OR EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.workspace_id = ${cleanWid} AND wk_ws.keyword_id = ksp.keyword_id
        ))
      ORDER BY ksp.is_displaced ASC, ksp.rank_position ASC NULLS LAST;
    `.catch((err) => { captureDbErr(err); return []; }),
    sql`
      SELECT
        cp.id,
        cp.username,
        cp.display_name,
        cp.avatar_url,
        COALESCE(
          (SELECT ww_tm.sweep_mode FROM workspace_watchlist ww_tm WHERE ww_tm.workspace_id = ${effectiveWatchlistWid} AND ww_tm.entity_type = 'creator' AND LOWER(ww_tm.entity_key) = LOWER(cp.username) LIMIT 1),
          'metrics_only'
        ) AS tracking_mode,
        COALESCE(
          (SELECT NOT ww_ac.is_paused FROM workspace_watchlist ww_ac WHERE ww_ac.workspace_id = ${effectiveWatchlistWid} AND ww_ac.entity_type = 'creator' AND LOWER(ww_ac.entity_key) = LOWER(cp.username) LIMIT 1),
          TRUE
        ) AS is_active,
        cp.monthly_reach,
        cp.delta_reach_24h,
        cp.reach_delta_7d,
        cp.profile_views,
        cp.delta_views_24h,
        cp.views_delta_7d,
        cp.total_pins,
        cp.delta_pins_24h,
        cp.pins_delta_7d,
        cp.total_boards,
        cp.delta_boards_24h,
        cp.boards_delta_7d,
        cp.follower_count,
        cp.activity_status,
        cp.last_synced_at,
        cp.metadata
      FROM competitor_profiles cp
      JOIN (
        SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')), '') AS username, 1 AS priority
        FROM public.universal_master_pins
        WHERE pin_id = ${cleanPinId}
          AND creator_username IS NOT NULL
          AND btrim(creator_username) <> ''
        UNION ALL
        SELECT COALESCE(
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(origin_creator_username, ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(pinner_username, ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'pinner'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'origin_pinner'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'domain_official_user'->>'username', ''), '@', '')), '')
        ) AS username, 2 AS priority
        FROM public.universal_master_pins
        WHERE pin_id = ${cleanPinId}
        UNION ALL
        SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(cp_wctp.username, ''), '@', '')), '') AS username, 3 AS priority
        FROM public.workspace_creator_tracked_pins wctp
        JOIN public.competitor_profiles cp_wctp ON cp_wctp.id = wctp.competitor_id
        WHERE wctp.pin_id = ${cleanPinId}
          AND wctp.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
      ) pc ON LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(pc.username, ''), '@', '')))
      WHERE pc.username IS NOT NULL AND btrim(pc.username) <> ''
        AND (
          ${cleanWid}::int IS NULL
          OR EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id
            WHERE fci.competitor_id = cp.id
              AND fci.workspace_id = ${cleanWid}
              AND kf.workspace_id = ${cleanWid}
          )
          OR EXISTS (
            SELECT 1
            FROM workspace_watchlist ww
            WHERE ww.workspace_id = ${cleanWid}
              AND ww.entity_type = 'creator'
              AND LOWER(ww.entity_key) = LOWER(cp.username)
          )
          OR EXISTS (
            SELECT 1
            FROM workspace_creator_tracked_pins wctp_ws
            WHERE wctp_ws.workspace_id = ${cleanWid}
              AND wctp_ws.competitor_id = cp.id
              AND wctp_ws.pin_id = ${cleanPinId}
              AND wctp_ws.is_active = TRUE
          )
        )
      ORDER BY pc.priority ASC, cp.last_synced_at DESC NULLS LAST, cp.id ASC
      LIMIT 1;
    `.catch((err) => {
      console.warn(`[dossier-reader] Creator profile enrichment query warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    }),
    sql`
      WITH explicit_tracked AS (
        SELECT
          ctp.folder_id,
          ctp.workspace_id AS workspace_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          ctp.source_type,
          ctp.source_ref,
          ctp.seed_query,
          ctp.added_at,
          NULL::text AS notes,
          'tracked'::text AS membership_type,
          TRUE AS can_remove
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
        WHERE ctp.pin_id = ${cleanPinId}
          AND ctp.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR ctp.workspace_id = ${cleanWid})
      ),
      newborn_promoted AS (
        SELECT DISTINCT ON (nb.folder_id)
          nb.folder_id,
          kf.workspace_id AS workspace_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          'newborn'::text AS source_type,
          'discover_promote'::text AS source_ref,
          nb.seed_query,
          nb.added_at,
          nb.notes,
          'newborn_promoted'::text AS membership_type,
          TRUE AS can_remove
        FROM (
          SELECT
            COALESCE(wnp.folder_id, kf_fallback.id) AS folder_id,
            wnp.workspace_id,
            wnp.seed_query,
            COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS added_at,
            NULL::text AS notes,
            0 AS priority
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf_fallback
            ON wnp.folder_id IS NULL
            AND kf_fallback.workspace_id = wnp.workspace_id
            AND wnp.seed_query IS NOT NULL
            AND BTRIM(wnp.seed_query) <> ''
            AND LOWER(BTRIM(kf_fallback.name)) = LOWER(BTRIM(wnp.seed_query))
          WHERE wnp.pin_id = ${cleanPinId}
            AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
            AND COALESCE(wnp.folder_id, kf_fallback.id) IS NOT NULL
            AND (
              wnp.stage = 'promoted'
              OR wnp.promoted_at IS NOT NULL
            )
        ) nb
        JOIN keyword_folders kf ON kf.id = nb.folder_id AND kf.workspace_id = nb.workspace_id
        WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
          AND NOT EXISTS (
            SELECT 1 FROM explicit_tracked et_ex WHERE et_ex.folder_id = nb.folder_id
          )
        ORDER BY nb.folder_id ASC, nb.priority ASC, nb.added_at DESC NULLS LAST
      ),
      serp_cluster_folders AS (
        SELECT
          kf.id AS folder_id,
          kf.workspace_id AS workspace_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          CASE
            WHEN BOOL_OR(ksp.is_displaced = FALSE AND ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1)
              THEN 'serp'
            ELSE 'vault'
          END AS source_type,
          COUNT(DISTINCT ksp.keyword_id)::int AS keyword_count,
          MIN(COALESCE(ksp.rank_position, ksp.last_known_rank))::int AS best_rank,
          MAX(COALESCE(ksp.crawled_at, ksp.updated_at, ksp.first_seen_at)) AS latest_seen_at
        FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi
          ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf
          ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        WHERE ksp.pin_id = ${cleanPinId}
          AND ((ksp.is_displaced = FALSE AND ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR ksp.is_displaced = TRUE)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
          AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        GROUP BY kf.id, kf.workspace_id, kf.name, kf.color
      )
      SELECT
        et.folder_id, et.workspace_id, et.folder_name, et.folder_color,
        et.source_type, et.source_ref, et.seed_query, et.added_at, et.notes,
        et.membership_type, et.can_remove,
        COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank
      FROM explicit_tracked et
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = et.folder_id
      UNION ALL
      SELECT
        np.folder_id, np.workspace_id, np.folder_name, np.folder_color,
        np.source_type, np.source_ref, np.seed_query, np.added_at, np.notes,
        np.membership_type, np.can_remove,
        COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank
      FROM newborn_promoted np
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = np.folder_id
      UNION ALL
      SELECT
        scf.folder_id, scf.workspace_id, scf.folder_name, scf.folder_color,
        scf.source_type, NULL::text AS source_ref, NULL::text AS seed_query,
        scf.latest_seen_at AS added_at, NULL::text AS notes,
        'cluster_serp'::text AS membership_type, FALSE AS can_remove,
        scf.keyword_count, scf.best_rank
      FROM serp_cluster_folders scf
      WHERE NOT EXISTS (SELECT 1 FROM explicit_tracked et2 WHERE et2.folder_id = scf.folder_id)
        AND NOT EXISTS (SELECT 1 FROM newborn_promoted np2 WHERE np2.folder_id = scf.folder_id)
      ORDER BY can_remove DESC, added_at DESC NULLS LAST, folder_id ASC;
    `.catch((err) => {
      console.warn(`[dossier-reader] Campaign provenance query warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    }),
    sql`
      SELECT
        wnp.pin_id,
        wnp.seed_query,
        wnp.stage,
        wnp.qualified,
        wnp.first_surface AS discovery_surface,
        wnp.discovered_surfaces,
        wnp.folder_id,
        wnp.source_keyword_id,
        wnp.first_run_id,
        wnp.last_run_id,
        wnp.snowball_parent_pin_id,
        wnp.snowball_hop,
        wnp.discovery_board_name,
        wnp.discovery_board_url,
        wnp.golden_score,
        wnp.is_golden_pin,
        wnp.is_rookie_outlier,
        wnp.outlier_ratio,
        wnp.consecutive_qualifying_days,
        wnp.last_qualified_date,
        wnp.crossover_blueprint,
        wnp.promoted_destinations,
        wnp.watchlist_added_at,
        wnp.promoted_at,
        wnp.last_polled_at,
        wnp.first_seen_at,
        wnp.last_seen_at,
        wnp.updated_at,
        COALESCE(wnp.metadata, '{}'::jsonb) AS metadata,
        ump.title,
        ump.description,
        ump.alt_text,
        ump.image_url,
        ump.image_signature,
        ump.dominant_color,
        ump.destination_url,
        ump.clean_domain,
        ump.is_linkless,
        ump.pinner_username,
        ump.origin_creator_username,
        ump.creator_username AS effective_creator_username,
        ump.is_repin,
        ump.board_id,
        ump.board_name,
        ump.board_url,
        ump.board_order_modified_at,
        ump.upload_provenance,
        ump.creation_method AS raw_creation_method,
        ump.has_ai_disclosure,
        ump.is_video,
        ump.is_carousel,
        ump.is_product,
        ump.created_at_pinterest,
        ump.save_count,
        ump.repin_count,
        ump.comment_count,
        ump.share_count,
        ump.reaction_count,
        ump.is_hydrated,
        ump.daily_repin_velocity AS repin_per_day,
        ump.daily_save_velocity AS save_per_day,
        ump.delta_repins_24h AS daily_repin_delta,
        ump.delta_saves_24h AS daily_save_delta,
        ump.visual_annotations,
        ump.save_count AS anchor_baseline_saves,
        NULL::boolean AS anchor_active,
        NULL::timestamptz AS anchor_last_crawled_at,
        NULL::text AS anchor_notes,
        nkf.name AS folder_name,
        nkf.color AS folder_color
      FROM workspace_newborn_pins wnp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN keyword_folders nkf
        ON nkf.id = wnp.folder_id
        AND nkf.workspace_id = wnp.workspace_id
      WHERE wnp.pin_id = ${cleanPinId}
        AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
      ORDER BY wnp.promoted_at DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST
      LIMIT 1;
    `.catch((err) => {
      captureDbErr(err);
      console.warn(`[dossier-reader] Newborn provenance query warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    }),
    sql`
      SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused, notes, created_at
      FROM workspace_watchlist
      WHERE workspace_id = ${effectiveWatchlistWid}
        AND entity_type = 'pin'
        AND entity_key = ${cleanPinId}
      LIMIT 1;
    `.catch((err) => {
      captureDbErr(err);
      console.warn(`[dossier-reader] Watchlist lookup warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    }),
    sql`
      SELECT
        wctp.workspace_id,
        wctp.competitor_id,
        wctp.pin_id,
        wctp.enrollment_source,
        wctp.source_folder_id,
        wctp.is_active,
        wctp.enrolled_at,
        wctp.updated_at,
        cp.username AS creator_username,
        cp.display_name AS creator_display_name,
        kf.name AS source_folder_name
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      LEFT JOIN keyword_folders kf
        ON kf.id = wctp.source_folder_id
        AND kf.workspace_id = wctp.workspace_id
      WHERE wctp.pin_id = ${cleanPinId}
        AND wctp.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
      ORDER BY wctp.enrolled_at DESC, wctp.competitor_id ASC;
    `.catch((err) => {
      console.warn(`[dossier-reader] Creator tracked pins query warning for pin ${cleanPinId}:`, err?.message || err);
      return [];
    })
  ]);

  return {
    pin: pinRows?.[0] || null,
    trajectoryRows: Array.isArray(trajectoryRows) ? trajectoryRows : [],
    serpRows: Array.isArray(serpRows) ? serpRows : [],
    creatorProfile: creatorRows?.[0] || null,
    trackedCampaignRows: Array.isArray(trackedCampaignRows) ? trackedCampaignRows : [],
    newbornContextRow: newbornRows?.[0] || null,
    watchlistRow: watchlistRows?.[0] || null,
    creatorTrackedRows: Array.isArray(creatorTrackedRows) ? creatorTrackedRows : [],
    workspaceId: effectiveWatchlistWid,
    dbError
  };
}

export async function queryPinTrajectoryRows(dbSql, cleanId, parsedDays = null) {
  if (parsedDays !== null) {
    return await dbSql`
      SELECT
        recorded_date::text AS snapshot_date,
        is_hydrated,
        save_count,
        daily_save_velocity,
        daily_repin_velocity,
        reaction_count,
        repin_count,
        comment_count,
        share_count,
        updated_at,
        updated_at AS crawled_at,
        (SELECT ump.created_at_pinterest FROM universal_master_pins ump WHERE ump.pin_id = pins_daily_metrics.pin_id) AS created_at_pinterest
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanId}
        AND recorded_date >= CURRENT_DATE - MAKE_INTERVAL(days => ${parsedDays})
      ORDER BY recorded_date ASC;
    `;
  }

  return await dbSql`
    SELECT
      recorded_date::text AS snapshot_date,
      is_hydrated,
      save_count,
      daily_save_velocity,
      daily_repin_velocity,
      reaction_count,
      repin_count,
      comment_count,
      share_count,
      updated_at,
      updated_at AS crawled_at,
      (SELECT ump.created_at_pinterest FROM universal_master_pins ump WHERE ump.pin_id = pins_daily_metrics.pin_id) AS created_at_pinterest
    FROM pins_daily_metrics
    WHERE pin_id = ${cleanId}
    ORDER BY recorded_date ASC;
  `;
}
