/**
 * Watchlist Campaign Association Loader (`src/modules/workspaces/watchlist-campaign-maps.mjs`)
 *
 * Extracted from `watchlist-formatter.mjs` (`< 220 LOC`) to populate `campaigns[]`
 * across all 3 watched entity types (`pin`, `creator`, `domain`).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';

function appendCampaign(map, key, entry) {
  if (!key || !entry || !Number.isInteger(entry.folder_id) || entry.folder_id <= 0) return;
  if (!map.has(key)) map.set(key, []);
  const arr = map.get(key);
  if (!arr.some((c) => c.folder_id === entry.folder_id)) {
    arr.push(entry);
  }
}

export async function queryWatchlistCampaignMaps(sql, wid, rawRows = []) {
  const campaignsByPin = new Map();
  const campaignsByCreator = new Map();
  const campaignsByDomain = new Map();

  const pinIds = [];
  const creatorKeys = [];
  const domainKeys = [];
  const originFolderIds = new Set();

  for (const r of rawRows) {
    const et = String(r?.entity_type || '').toLowerCase();
    const ek = String(r?.entity_key || '').trim();
    if (!ek) continue;
    if (et === 'pin') pinIds.push(ek);
    else if (et === 'creator') creatorKeys.push(ek.replace(/^@+/, '').toLowerCase());
    else if (et === 'domain') domainKeys.push(ek.toLowerCase());
    const fid = Number(r?.added_from_folder_id);
    if (Number.isInteger(fid) && fid > 0) originFolderIds.add(fid);
  }

  const uniqPins = Array.from(new Set(pinIds));
  const uniqCreators = Array.from(new Set(creatorKeys));
  const uniqDomains = Array.from(new Set(domainKeys));
  const uniqOriginFolders = Array.from(originFolderIds);

  const [pinCampRows, creatorCampRows, domainCampRows, originFolderRows] = await Promise.all([
    uniqPins.length > 0
      ? sql`
          WITH combined AS (
            SELECT ctp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color, ctp.source_type, 0 AS priority
            FROM campaign_tracked_pins ctp
            JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
            WHERE ctp.pin_id = ANY(${uniqPins}::text[])
              AND ctp.is_active = TRUE
              AND ctp.workspace_id = ${wid}
            UNION ALL
            SELECT wnp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color, 'newborn'::text AS source_type, 1 AS priority
            FROM workspace_newborn_pins wnp
            JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
            WHERE wnp.workspace_id = ${wid}
              AND wnp.pin_id = ANY(${uniqPins}::text[])
              AND wnp.folder_id IS NOT NULL
              AND wnp.stage <> 'discarded'
            UNION ALL
            SELECT
              ksp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color,
              CASE
                WHEN BOOL_OR(ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1)))
                  THEN 'serp'
                ELSE 'vault'
              END AS source_type,
              3 AS priority
            FROM keyword_serp_positions ksp
            JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
            JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
            WHERE ksp.workspace_id = ${wid}
              AND ksp.pin_id = ANY(${uniqPins}::text[])
              AND ((ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))) OR ksp.is_displaced = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              )
            GROUP BY ksp.pin_id, kf.id, kf.name, kf.color
          )
          SELECT DISTINCT ON (pin_id, folder_id) pin_id, folder_id, folder_name, folder_color, source_type
          FROM combined
          ORDER BY pin_id ASC, folder_id ASC, priority ASC;
        `
      : Promise.resolve([]),
    uniqCreators.length > 0
      ? sql`
          SELECT DISTINCT
            cp.username AS creator_key,
            kf.id AS folder_id,
            kf.name AS folder_name,
            kf.color AS folder_color,
            COALESCE(NULLIF(BTRIM(fci.source), ''), 'campaign') AS source_type
          FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.workspace_id = ${wid}
            AND fci.is_active = TRUE
            AND cp.username = ANY(${uniqCreators}::text[])
          ORDER BY creator_key ASC, kf.id ASC;
        `
      : Promise.resolve([]),
    uniqDomains.length > 0
      ? sql`
          WITH domain_combined AS (
            SELECT
              REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain_key,
              kf.id AS folder_id,
              kf.name AS folder_name,
              kf.color AS folder_color,
              'pinned'::text AS source_type,
              0 AS priority
            FROM folder_pinned_domains fpd
            JOIN keyword_folders kf ON kf.id = fpd.folder_id AND kf.workspace_id = fpd.workspace_id
            WHERE fpd.workspace_id = ${wid}
              AND REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') = ANY(${uniqDomains}::text[])
            UNION ALL
            SELECT
              ump.clean_domain AS domain_key,
              kf.id AS folder_id,
              kf.name AS folder_name,
              kf.color AS folder_color,
              CASE
                WHEN BOOL_OR(ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1)))
                  THEN 'serp'
                ELSE 'vault'
              END AS source_type,
              1 AS priority
            FROM keyword_serp_positions ksp
            JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
            JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
            JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
            WHERE ksp.workspace_id = ${wid}
              AND ${liveMasterPinPredicateSql(sql, 'ump')}
              AND COALESCE(ump.is_linkless, FALSE) = FALSE
              AND ump.clean_domain = ANY(${uniqDomains}::text[])
              AND ((ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))) OR ksp.is_displaced = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              )
            GROUP BY ump.clean_domain, kf.id, kf.name, kf.color
          )
          SELECT DISTINCT ON (domain_key, folder_id) domain_key, folder_id, folder_name, folder_color, source_type
          FROM domain_combined
          ORDER BY domain_key ASC, folder_id ASC, priority ASC;
        `
      : Promise.resolve([]),
    uniqOriginFolders.length > 0
      ? sql`
          SELECT id AS folder_id, name AS folder_name, color AS folder_color
          FROM keyword_folders
          WHERE workspace_id = ${wid}
            AND id = ANY(${uniqOriginFolders}::int[]);
        `
      : Promise.resolve([])
  ]);

  const folderById = new Map();
  for (const fr of (Array.isArray(originFolderRows) ? originFolderRows : [])) {
    const fid = Number(fr?.folder_id);
    if (Number.isInteger(fid) && fid > 0) {
      folderById.set(fid, {
        folder_id: fid,
        folder_name: fr.folder_name ? decodeHtmlEntities(String(fr.folder_name)) : `Campaign #${fid}`,
        folder_color: fr.folder_color || null,
        source_type: 'watchlist_origin'
      });
    }
  }

  for (const cr of (Array.isArray(pinCampRows) ? pinCampRows : [])) {
    const pid = String(cr.pin_id || '').trim();
    const fid = Number(cr.folder_id);
    appendCampaign(campaignsByPin, pid, {
      folder_id: fid,
      folder_name: cr.folder_name ? decodeHtmlEntities(String(cr.folder_name)) : `Campaign #${fid}`,
      folder_color: cr.folder_color || null,
      source_type: String(cr.source_type || 'tracked').trim().toLowerCase()
    });
  }

  for (const cr of (Array.isArray(creatorCampRows) ? creatorCampRows : [])) {
    const ck = String(cr.creator_key || '').trim().toLowerCase();
    const fid = Number(cr.folder_id);
    appendCampaign(campaignsByCreator, ck, {
      folder_id: fid,
      folder_name: cr.folder_name ? decodeHtmlEntities(String(cr.folder_name)) : `Campaign #${fid}`,
      folder_color: cr.folder_color || null,
      source_type: String(cr.source_type || 'campaign').trim().toLowerCase()
    });
  }

  for (const dr of (Array.isArray(domainCampRows) ? domainCampRows : [])) {
    const dk = String(dr.domain_key || '').trim().toLowerCase();
    const fid = Number(dr.folder_id);
    appendCampaign(campaignsByDomain, dk, {
      folder_id: fid,
      folder_name: dr.folder_name ? decodeHtmlEntities(String(dr.folder_name)) : `Campaign #${fid}`,
      folder_color: dr.folder_color || null,
      source_type: String(dr.source_type || 'pinned').trim().toLowerCase()
    });
  }

  for (const r of rawRows) {
    const fid = Number(r?.added_from_folder_id);
    const originFolder = Number.isInteger(fid) && fid > 0 ? folderById.get(fid) : null;
    if (!originFolder) continue;
    const et = String(r?.entity_type || '').toLowerCase();
    const ek = String(r?.entity_key || '').trim();
    if (et === 'pin') appendCampaign(campaignsByPin, ek, originFolder);
    else if (et === 'creator') appendCampaign(campaignsByCreator, ek.toLowerCase(), originFolder);
    else if (et === 'domain') appendCampaign(campaignsByDomain, ek.toLowerCase(), originFolder);
  }

  return { campaignsByPin, campaignsByCreator, campaignsByDomain };
}
