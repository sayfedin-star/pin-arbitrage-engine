/**
 * src/modules/pulse/pulse-queries-creators.mjs
 *
 * Extracted creator, winner, and domain-leader SQL queries for the Global 24h Pulse engine
 * (`< 500 LOC`, strictly re-exported by `src/modules/pulse/pulse-queries.mjs`).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

const decodePulseText = (v) => (typeof v === 'string' && v ? decodeHtmlEntities(v) : (v ?? ''));
const sanitizePulseDestUrl = (v) => (typeof v === 'string' && v ? (sanitizeDestinationUrl(v) || '') : '');
const sanitizePulseImgUrl = (v) => (typeof v === 'string' && v ? (sanitizeHttpUrl(v, { allowRelative: false }) || '') : '');

/**
 * Query 6: Top 120 Surging Competitor & Creator Pins (competitor_board_pins + universal_master_pins)
 */
export async function queryViralCreatorPins(sql, folderIdNum, wid = 1, windowParam = '24h') {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const win = String(windowParam || '24h').toLowerCase();
  const windowOrderExpr = win === '5d'
    ? sql`COALESCE(ump.gains_5d, ump.daily_save_velocity, 0)`
    : win === '7d'
      ? sql`COALESCE(ump.gains_7d, ump.daily_save_velocity, 0)`
      : win === '10d'
        ? sql`COALESCE(ump.gains_10d, ump.daily_save_velocity, 0)`
        : (win === '15d' || win === '30d')
          ? sql`COALESCE(ump.gains_15d, ump.daily_save_velocity, 0)`
          : sql`COALESCE(ump.daily_save_velocity, 0)`;

  const rows = await sql`
    SELECT * FROM (
      SELECT DISTINCT ON (ump.pin_id)
        ump.pin_id,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        LEFT(COALESCE(NULLIF(ump.description, ''), ''), 120) AS description,
        LEFT(COALESCE(NULLIF(ump.alt_text, ''), ''), 120) AS alt_text,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
        COALESCE(NULLIF(ump.domain, ''), '') AS domain,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        cp.username AS creator_username,
        ump.save_count,
        ump.repin_count,
        ump.is_hydrated,
        COALESCE(ump.daily_save_velocity, 0) AS daily_save_velocity,
        COALESCE(ump.delta_saves_24h, 0) AS delta_saves_24h,
        COALESCE(ump.delta_repins_24h, 0) AS delta_repins_24h,
        COALESCE(ump.gains_5d, 0) AS gains_5d,
        COALESCE(ump.gains_7d, 0) AS gains_7d,
        COALESCE(ump.gains_10d, 0) AS gains_10d,
        COALESCE(ump.gains_15d, 0) AS gains_15d,
        ump.created_at_pinterest,
        COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
        ${windowOrderExpr} AS window_sort_gain
      FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE COALESCE(NULLIF(ump.image_url, ''), '') <> ''
        AND (
          (${folderIdNum}::int IS NULL AND (EXISTS (
            SELECT 1 FROM folder_competitor_items fci_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = fci_ws.folder_id
            WHERE fci_ws.competitor_id = cbp.competitor_id AND kf_ws.workspace_id = ${safeWid}
          ) OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww_ws
            WHERE ww_ws.workspace_id = ${safeWid} AND ww_ws.entity_type = 'creator' AND LOWER(ww_ws.entity_key) = LOWER(cp.username)
          )))
          OR (cp.source_folder_id = ${folderIdNum}::int AND EXISTS (
            SELECT 1 FROM keyword_folders kf_src
            WHERE kf_src.id = cp.source_folder_id AND kf_src.workspace_id = ${safeWid}
          ))
          OR EXISTS (
            SELECT 1 FROM folder_competitor_items fci
            JOIN keyword_folders kf_scope ON kf_scope.id = fci.folder_id
            WHERE fci.competitor_id = cbp.competitor_id
              AND fci.folder_id = ${folderIdNum}::int
              AND kf_scope.workspace_id = ${safeWid}
          )
        )
        AND (ump.daily_save_velocity > 0 OR COALESCE(ump.delta_saves_24h, 0) > 0 OR COALESCE(ump.delta_repins_24h, 0) > 0 OR COALESCE(ump.save_count, 0) >= 50)
      ORDER BY ump.pin_id, ${windowOrderExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    ) deduped
    ORDER BY deduped.window_sort_gain DESC NULLS LAST, deduped.save_count DESC NULLS LAST
    LIMIT 120;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => markWireDecoded({
    ...r,
    title: decodePulseText(r.title),
    description: decodePulseText(r.description),
    alt_text: decodePulseText(r.alt_text),
    board_name: decodePulseText(r.board_name),
    destination_url: sanitizePulseDestUrl(r.destination_url),
    image_url: sanitizePulseImgUrl(r.image_url)
  }));
}

/**
 * Query 4: Breakout Creators with Historical Delta Fallbacks and Top 3 Driver Pins
 */
export async function queryBreakoutCreators(sql, folderIdNum, wid = 1) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const rows = await sql`
    WITH snap_prev1d AS (
      SELECT competitor_id, monthly_reach AS prev_reach_1d, profile_views AS prev_views_1d
      FROM competitor_history_snapshots
      WHERE recorded_date = CURRENT_DATE - 1
    ),
    snap_prev7d AS (
      SELECT competitor_id, monthly_reach AS prev_reach_7d, profile_views AS prev_views_7d
      FROM competitor_history_snapshots
      WHERE recorded_date = CURRENT_DATE - 7
    ),
    active_creators AS (
      SELECT
        cprof.id,
        cprof.username,
        cprof.display_name,
        cprof.avatar_url,
        cprof.bio,
        cprof.website_url,
        COALESCE(cprof.monthly_reach, 0) AS monthly_reach,
        COALESCE(cprof.profile_views, 0) AS profile_views,
        COALESCE(cprof.total_pins, 0) AS total_pins,
        COALESCE(cprof.total_boards, 0) AS total_boards,
        COALESCE(cprof.follower_count, 0) AS follower_count,
        COALESCE(cprof.delta_reach_24h, 0) AS delta_reach_24h,
        COALESCE(cprof.delta_views_24h, 0) AS delta_views_24h,
        COALESCE(cprof.reach_delta_7d, 0) AS reach_delta_7d,
        COALESCE(cprof.views_delta_7d, 0) AS views_delta_7d,
        COALESCE(cprof.delta_pins_24h, 0) AS delta_pins_24h,
        cprof.last_synced_at,
        CASE
          WHEN COALESCE(cprof.delta_reach_24h, 0) <> 0 THEN cprof.delta_reach_24h
          WHEN sp1.prev_reach_1d IS NOT NULL AND sp1.prev_reach_1d > 0 THEN (cprof.monthly_reach - sp1.prev_reach_1d)
          ELSE 0
        END AS effective_delta_reach_24h,
        CASE
          WHEN COALESCE(cprof.delta_views_24h, 0) <> 0 THEN cprof.delta_views_24h
          WHEN sp1.prev_views_1d IS NOT NULL AND sp1.prev_views_1d > 0 THEN (cprof.profile_views - sp1.prev_views_1d)
          ELSE 0
        END AS effective_delta_views_24h,
        CASE
          WHEN COALESCE(cprof.reach_delta_7d, 0) <> 0 THEN cprof.reach_delta_7d
          WHEN sp7.prev_reach_7d IS NOT NULL AND sp7.prev_reach_7d > 0 THEN (cprof.monthly_reach - sp7.prev_reach_7d)
          ELSE 0
        END AS effective_reach_delta_7d,
        CASE
          WHEN COALESCE(cprof.views_delta_7d, 0) <> 0 THEN cprof.views_delta_7d
          WHEN sp7.prev_views_7d IS NOT NULL AND sp7.prev_views_7d > 0 THEN (cprof.profile_views - sp7.prev_views_7d)
          ELSE 0
        END AS effective_views_delta_7d
      FROM competitor_profiles cprof
      LEFT JOIN snap_prev1d sp1 ON sp1.competitor_id = cprof.id
      LEFT JOIN snap_prev7d sp7 ON sp7.competitor_id = cprof.id
      WHERE cprof.is_active = TRUE
        AND (
          cprof.monthly_reach > 0 OR cprof.profile_views > 0
          OR cprof.delta_reach_24h <> 0 OR cprof.delta_views_24h <> 0
          OR cprof.reach_delta_7d <> 0
          OR sp1.prev_reach_1d IS NOT NULL
        )
        AND (
          (${folderIdNum}::int IS NULL AND (EXISTS (
            SELECT 1 FROM folder_competitor_items fci_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = fci_ws.folder_id
            WHERE fci_ws.competitor_id = cprof.id AND kf_ws.workspace_id = ${safeWid}
          ) OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww_ws
            WHERE ww_ws.workspace_id = ${safeWid} AND ww_ws.entity_type = 'creator' AND LOWER(ww_ws.entity_key) = LOWER(cprof.username)
          )))
          OR (cprof.source_folder_id = ${folderIdNum}::int AND EXISTS (
            SELECT 1 FROM keyword_folders kf_src
            WHERE kf_src.id = cprof.source_folder_id AND kf_src.workspace_id = ${safeWid}
          ))
          OR EXISTS (
            SELECT 1 FROM folder_competitor_items fci
            JOIN keyword_folders kf_scope ON kf_scope.id = fci.folder_id
            WHERE fci.competitor_id = cprof.id
              AND fci.folder_id = ${folderIdNum}::int
              AND kf_scope.workspace_id = ${safeWid}
          )
        )
    ),
    top_creators AS (
      SELECT *
      FROM active_creators
      WHERE (effective_delta_reach_24h > 0 OR effective_reach_delta_7d > 0 OR monthly_reach > 0)
      ORDER BY
        effective_delta_reach_24h DESC,
        effective_reach_delta_7d DESC,
        monthly_reach DESC
      LIMIT 60
    ),
    candidate_creator_pins AS (
      SELECT
        cbp.competitor_id,
        ump.pin_id,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        COALESCE(NULLIF(ump.domain, ''), '') AS link_domain,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
        ump.save_count,
        ump.repin_count,
        COALESCE(ump.delta_saves_24h, ump.daily_save_velocity, 0)::numeric AS delta_saves_24h,
        COALESCE(ump.daily_save_velocity, 0)::numeric AS daily_save_velocity,
        ump.created_at_pinterest
      FROM competitor_board_pins cbp
      JOIN top_creators tc ON tc.id = cbp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE COALESCE(NULLIF(ump.image_url, ''), '') <> ''

      UNION ALL

      SELECT
        tc.id AS competitor_id,
        ump.pin_id,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        COALESCE(NULLIF(ump.domain, ''), '') AS link_domain,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
        ump.save_count,
        ump.repin_count,
        COALESCE(ump.delta_saves_24h, ump.daily_save_velocity, 0)::numeric AS delta_saves_24h,
        COALESCE(ump.daily_save_velocity, 0)::numeric AS daily_save_velocity,
        ump.created_at_pinterest
      FROM universal_master_pins ump
      JOIN top_creators tc ON LOWER(TRIM(REPLACE(COALESCE(tc.username, ''), '@', ''))) = LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
      WHERE COALESCE(NULLIF(ump.image_url, ''), '') <> ''
    ),
    deduped_creator_pins AS (
      SELECT DISTINCT ON (ccp.competitor_id, ccp.pin_id)
        ccp.competitor_id, ccp.pin_id, ccp.title, ccp.image_url, ccp.board_name,
        ccp.link_domain, ccp.destination_url, ccp.save_count, ccp.repin_count,
        ccp.delta_saves_24h, ccp.daily_save_velocity, ccp.created_at_pinterest
      FROM candidate_creator_pins ccp
      ORDER BY ccp.competitor_id, ccp.pin_id, GREATEST(ccp.delta_saves_24h, ccp.daily_save_velocity) DESC, ccp.save_count DESC
    ),
    ranked_pins AS (
      SELECT
        dcp.*,
        ROW_NUMBER() OVER (
          PARTITION BY dcp.competitor_id
          ORDER BY (CASE WHEN GREATEST(dcp.delta_saves_24h, dcp.daily_save_velocity) > 0 THEN 1 ELSE 0 END) DESC,
                   GREATEST(dcp.delta_saves_24h, dcp.daily_save_velocity) DESC,
                   dcp.save_count DESC
        ) AS rn
      FROM deduped_creator_pins dcp
      WHERE dcp.daily_save_velocity > 0 OR dcp.delta_saves_24h > 0 OR dcp.save_count > 0
    ),
    driver_pins_agg AS (
      SELECT
        rp.competitor_id,
        jsonb_agg(
          jsonb_build_object(
            'pin_id', rp.pin_id,
            'title', rp.title,
            'image_url', rp.image_url,
            'board_name', rp.board_name,
            'link_domain', rp.link_domain,
            'destination_url', rp.destination_url,
            'save_count', rp.save_count,
            'repin_count', rp.repin_count,
            'delta_saves_24h', rp.delta_saves_24h,
            'daily_save_velocity', rp.daily_save_velocity,
            'created_at_pinterest', rp.created_at_pinterest
          )
          ORDER BY rp.rn ASC
        ) AS driver_pins
      FROM ranked_pins rp
      WHERE rp.rn <= 3
      GROUP BY rp.competitor_id
    )
    SELECT
      tc.id, tc.username, tc.display_name, tc.avatar_url, tc.bio, tc.website_url,
      tc.monthly_reach, tc.profile_views, tc.total_pins, tc.total_boards, tc.follower_count,
      tc.delta_reach_24h, tc.delta_views_24h, tc.reach_delta_7d, tc.views_delta_7d,
      tc.delta_pins_24h, tc.last_synced_at,
      tc.effective_delta_reach_24h, tc.effective_delta_views_24h,
      tc.effective_reach_delta_7d, tc.effective_views_delta_7d,
      COALESCE(dpa.driver_pins, '[]'::jsonb) AS driver_pins
    FROM top_creators tc
    LEFT JOIN driver_pins_agg dpa ON dpa.competitor_id = tc.id
    ORDER BY
      GREATEST(tc.effective_delta_reach_24h, tc.effective_delta_views_24h) DESC,
      tc.monthly_reach DESC;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => markWireDecoded({
    ...r,
    display_name: decodePulseText(r.display_name),
    bio: decodePulseText(r.bio),
    website_url: sanitizePulseDestUrl(r.website_url),
    avatar_url: sanitizePulseImgUrl(r.avatar_url),
    driver_pins: (Array.isArray(r.driver_pins) ? r.driver_pins : []).map((dp) => (
      dp && typeof dp === 'object'
        ? markWireDecoded({
            ...dp,
            title: decodePulseText(dp.title),
            board_name: decodePulseText(dp.board_name),
            destination_url: sanitizePulseDestUrl(dp.destination_url),
            image_url: sanitizePulseImgUrl(dp.image_url)
          })
        : dp
    ))
  }));
}

/**
 * Query 5: PinArchive 24h Winners & Domain Arbitrage Leaders (universal_master_pins SSOT)
 */
export async function queryWinnersAndDomains(sql, wid = 1, folderIdNum = null) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const [paWinners, domainRollups] = await Promise.all([
    sql`
      SELECT
        ump.pin_id,
        COALESCE(NULLIF(ump.creator_username, ''), '') AS account_username,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        LEFT(COALESCE(NULLIF(ump.description, ''), ''), 120) AS description,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS link,
        COALESCE(NULLIF(ump.domain, ''), '') AS domain,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
        ump.save_count AS saves,
        ump.repin_count AS repins,
        COALESCE(ump.comment_count, 0) AS comments,
        COALESCE(ump.daily_save_velocity, 0) AS velocity,
        COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS annotations,
        ump.created_at_pinterest,
        ump.first_discovered_at AS first_seen_at,
        ump.updated_at AS last_updated_at
      FROM universal_master_pins ump
      WHERE (
        ump.daily_save_velocity > 0
        OR (COALESCE(ump.save_count, 0) >= 100 AND COALESCE(ump.last_scraped_at, ump.updated_at, NOW()) >= NOW() - INTERVAL '48 hours')
      )
      AND (
        EXISTS (
          SELECT 1
          FROM keyword_serp_positions ksp_ws
          JOIN keyword_folder_items kfi_ws ON kfi_ws.keyword_id = ksp_ws.keyword_id
          JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
          WHERE ksp_ws.pin_id = ump.pin_id
            AND kf_ws.workspace_id = ${safeWid}
            AND (${safeFid}::int IS NULL OR kfi_ws.folder_id = ${safeFid}::int)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp_ws.keyword_id AND kip.pin_id = ksp_ws.pin_id
            )
        )
        OR EXISTS (
          SELECT 1
          FROM campaign_tracked_pins ctp_ws
          WHERE ctp_ws.pin_id = ump.pin_id
            AND ctp_ws.workspace_id = ${safeWid}
            AND ctp_ws.is_active = TRUE
            AND (${safeFid}::int IS NULL OR ctp_ws.folder_id = ${safeFid}::int)
        )
        OR (${safeFid}::int IS NULL AND EXISTS (
          SELECT 1 FROM workspace_watchlist ww_ws
          WHERE ww_ws.workspace_id = ${safeWid} AND ww_ws.entity_type = 'pin' AND ww_ws.entity_key = ump.pin_id
        ))
      )
      ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 100;
    `,
    sql`
      SELECT
        dir.domain,
        COALESCE(dir.total_pins, 0) AS total_pins,
        COALESCE(dir.unique_urls, 1) AS unique_urls,
        COALESCE(dir.active_serp_pins, 0) AS active_serp_pins,
        COALESCE(dir.top3_pins, 0) AS top3_pins,
        COALESCE(dir.top10_pins, 0) AS top10_pins,
        COALESCE(dir.displaced_pins, 0) AS displaced_pins,
        dir.best_rank,
        dir.avg_rank,
        COALESCE(dir.visibility_score, 0) AS visibility_score,
        COALESCE(dir.total_saves, 0) AS total_saves,
        COALESCE(dir.avg_saves, 0) AS avg_saves,
        COALESCE(dir.total_repins, 0) AS total_repins,
        COALESCE(dir.avg_velocity, 0) AS avg_velocity,
        COALESCE(dir.pins_per_url, 1.0) AS pins_per_url,
        COALESCE(dir.accounts_count, 1) AS accounts_count,
        COALESCE(dir.sample_accounts, '[]'::jsonb) AS sample_accounts,
        COALESCE(dir.ad_network, 'unchecked') AS ad_network,
        COALESCE(dir.age_days, 0) AS age_days,
        dir.age_years,
        COALESCE(dir.arbitrage_score, 0) AS arbitrage_score
      FROM domain_intelligence_rollup dir
      WHERE (dir.avg_velocity > 0 OR dir.arbitrage_score > 0)
        AND (
          (${safeFid}::int IS NULL AND EXISTS (
            SELECT 1 FROM workspace_watchlist ww_ws
            WHERE ww_ws.workspace_id = ${safeWid}
              AND ww_ws.entity_type = 'domain'
              AND REGEXP_REPLACE(LOWER(ww_ws.entity_key), '^www\\.', '') = dir.domain
          ))
          OR EXISTS (
            SELECT 1 FROM folder_pinned_domains fpd_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = fpd_ws.folder_id
            WHERE kf_ws.workspace_id = ${safeWid}
              AND (${safeFid}::int IS NULL OR fpd_ws.folder_id = ${safeFid}::int)
              AND REGEXP_REPLACE(LOWER(fpd_ws.domain), '^www\\.', '') = dir.domain
          )
          OR EXISTS (
            SELECT 1
            FROM keyword_folders kf_s
            JOIN keyword_folder_items kfi_s ON kfi_s.folder_id = kf_s.id
            JOIN keyword_serp_positions ksp_s ON ksp_s.keyword_id = kfi_s.keyword_id
            JOIN universal_master_pins ump_s ON ump_s.pin_id = ksp_s.pin_id
            WHERE kf_s.workspace_id = ${safeWid}
              AND (${safeFid}::int IS NULL OR kfi_s.folder_id = ${safeFid}::int)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip_s
                WHERE kip_s.workspace_id = kf_s.workspace_id AND kip_s.keyword_id = ksp_s.keyword_id AND kip_s.pin_id = ksp_s.pin_id
              )
              AND REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump_s.clean_domain, ''))), '^www\\.', '') = dir.domain
          )
          OR EXISTS (
            SELECT 1
            FROM campaign_tracked_pins ctp_d
            JOIN universal_master_pins ump_d ON ump_d.pin_id = ctp_d.pin_id
            WHERE ctp_d.workspace_id = ${safeWid}
              AND ctp_d.is_active = TRUE
              AND (${safeFid}::int IS NULL OR ctp_d.folder_id = ${safeFid}::int)
              AND REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump_d.clean_domain, ''))), '^www\\.', '') = dir.domain
          )
        )
      ORDER BY dir.arbitrage_score DESC, dir.avg_velocity DESC
      LIMIT 30;
    `
  ]);
  const sanitizedWinners = (Array.isArray(paWinners) ? paWinners : []).map((r) => markWireDecoded({
    ...r,
    title: decodePulseText(r.title),
    description: decodePulseText(r.description),
    board_name: decodePulseText(r.board_name),
    link: sanitizePulseDestUrl(r.link),
    image_url: sanitizePulseImgUrl(r.image_url)
  }));
  return { paWinners: sanitizedWinners, domainRollups };
}
