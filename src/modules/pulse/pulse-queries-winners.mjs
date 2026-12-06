/**
 * src/modules/pulse/pulse-queries-winners.mjs
 *
 * Extracted Query 5 (`queryWinnersAndDomains`) for the Global 24h Pulse engine (`< 185 LOC`).
 * Re-exported by `pulse-queries-creators.mjs` and `pulse-queries.mjs` to stay `< 485 LOC`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

const decodePulseText = (v) => (typeof v === 'string' && v ? decodeHtmlEntities(v) : (v ?? ''));
const sanitizePulseDestUrl = (v) => (typeof v === 'string' && v ? (sanitizeDestinationUrl(v) || '') : '');
const sanitizePulseImgUrl = (v) => (typeof v === 'string' && v ? (sanitizeHttpUrl(v, { allowRelative: false }) || '') : '');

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
          JOIN keyword_folder_items kfi_ws
            ON kfi_ws.workspace_id = ksp_ws.workspace_id
           AND kfi_ws.keyword_id = ksp_ws.keyword_id
          JOIN keyword_folders kf_ws
            ON kf_ws.id = kfi_ws.folder_id
           AND kf_ws.workspace_id = kfi_ws.workspace_id
          WHERE ksp_ws.workspace_id = ${safeWid}
            AND ksp_ws.pin_id = ump.pin_id
            AND (${safeFid}::int IS NULL OR kfi_ws.folder_id = ${safeFid}::int)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp_ws.keyword_id AND kip.pin_id = ksp_ws.pin_id
            )
        )
        OR (${safeFid}::int IS NULL AND EXISTS (
          SELECT 1
          FROM keyword_serp_positions ksp_wk
          JOIN workspace_keywords wk_ws
            ON wk_ws.workspace_id = ksp_wk.workspace_id
           AND wk_ws.keyword_id = ksp_wk.keyword_id
          WHERE ksp_wk.workspace_id = ${safeWid}
            AND wk_ws.is_active = TRUE
            AND ksp_wk.pin_id = ump.pin_id
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp_wk.keyword_id AND kip.pin_id = ksp_wk.pin_id
            )
        ))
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
        COALESCE(df.ad_network, 'unchecked') AS ad_network,
        COALESCE(df.age_days, 0) AS age_days,
        df.age_years,
        COALESCE(dir.arbitrage_score, 0) AS arbitrage_score
      FROM domain_intelligence_rollup dir
      LEFT JOIN domain_facts df ON df.domain = dir.domain
      WHERE dir.workspace_id = ${safeWid}
        AND (dir.avg_velocity > 0 OR dir.arbitrage_score > 0)
        AND (
          (${safeFid}::int IS NULL AND EXISTS (
            SELECT 1 FROM workspace_watchlist ww_ws
            WHERE ww_ws.workspace_id = ${safeWid}
              AND ww_ws.entity_type = 'domain'
              AND REGEXP_REPLACE(LOWER(ww_ws.entity_key), '^www\\.', '') = dir.domain
          ))
          OR EXISTS (
            SELECT 1 FROM folder_pinned_domains fpd_ws
            JOIN keyword_folders kf_ws
              ON kf_ws.id = fpd_ws.folder_id
             AND kf_ws.workspace_id = fpd_ws.workspace_id
            WHERE kf_ws.workspace_id = ${safeWid}
              AND (${safeFid}::int IS NULL OR fpd_ws.folder_id = ${safeFid}::int)
              AND REGEXP_REPLACE(LOWER(fpd_ws.domain), '^www\\.', '') = dir.domain
          )
          OR EXISTS (
            SELECT 1
            FROM keyword_folders kf_s
            JOIN keyword_folder_items kfi_s
              ON kfi_s.folder_id = kf_s.id
             AND kfi_s.workspace_id = kf_s.workspace_id
            JOIN keyword_serp_positions ksp_s
              ON ksp_s.workspace_id = kf_s.workspace_id
             AND ksp_s.keyword_id = kfi_s.keyword_id
            JOIN universal_master_pins ump_s ON ump_s.pin_id = ksp_s.pin_id
            WHERE kf_s.workspace_id = ${safeWid}
              AND (${safeFid}::int IS NULL OR kfi_s.folder_id = ${safeFid}::int)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip_s
                WHERE kip_s.workspace_id = kf_s.workspace_id AND kip_s.keyword_id = ksp_s.keyword_id AND kip_s.pin_id = ksp_s.pin_id
              )
              AND REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump_s.clean_domain, ''))), '^www\\.', '') = dir.domain
          )
          OR (${safeFid}::int IS NULL AND EXISTS (
            SELECT 1
            FROM workspace_keywords wk_s
            JOIN keyword_serp_positions ksp_w
              ON ksp_w.workspace_id = wk_s.workspace_id
             AND ksp_w.keyword_id = wk_s.keyword_id
            JOIN universal_master_pins ump_w ON ump_w.pin_id = ksp_w.pin_id
            WHERE wk_s.workspace_id = ${safeWid}
              AND wk_s.is_active = TRUE
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip_w
                WHERE kip_w.workspace_id = wk_s.workspace_id AND kip_w.keyword_id = ksp_w.keyword_id AND kip_w.pin_id = ksp_w.pin_id
              )
              AND REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump_w.clean_domain, ''))), '^www\\.', '') = dir.domain
          ))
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
