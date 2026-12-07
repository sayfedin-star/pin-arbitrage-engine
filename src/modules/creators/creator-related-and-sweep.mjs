/**
 * src/modules/creators/creator-related-and-sweep.mjs
 *
 * Layer 4 helper for Creator Related-Pin Intersections, Live Single-Pin Harvest, and Audit Sweep.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { fetchRelatedModulesWithZoneA } from '../newborn/cookie-router.mjs';
import { extractCreatorAndLinkMeta, upsertCandidateGraphEdges } from '../related-pins/graph-writer.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { syncCompetitorProfile, resolveNumericCompetitorId } from './competitors-crud.mjs';
import { syncCompetitorBoards } from './boards-service.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';

const decodeSafeUrl = (raw) => (raw ? sanitizeHttpUrl(String(raw), { allowRelative: false }) : '');

/**
 * Calculate Multi-Seed Intersections, Account Retention Rate, and Traffic Leakage.
 */
export async function getCompetitorRelatedIntersections(sql, competitorId, options = {}) {
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const rawMin = options.min_overlap ?? options.min_seed_overlap;
  const minOverlap = (rawMin !== undefined && rawMin !== null) ? Math.max(1, Number(rawMin)) : 2;
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(Math.max(1, Number(options.limit) || 50), 200);
  const offset = (page - 1) * limit;
  const filter = options.filter || options.ownership_filter || 'all';
  const cleanSearch = (options.search && typeof options.search === 'string' && options.search.trim())
    ? escapeSqlWildcards(options.search.toLowerCase().trim())
    : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;

  const [[statsRow], rows, [countRow]] = await Promise.all([
    sql`
      SELECT
        (SELECT COUNT(*)::int FROM competitor_seed_pins WHERE workspace_id = ${wid} AND competitor_id = ${numericId}) AS total_seeds,
        COUNT(*)::int AS total_nodes,
        COUNT(DISTINCT cgn.candidate_pin_id)::int AS unique_candidates,
        COUNT(*) FILTER (
          WHERE BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
        )::int AS self_nodes,
        COUNT(*) FILTER (
          WHERE NOT (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          )
        )::int AS rival_nodes
      FROM competitor_seed_pins csp
      INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
      INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
      WHERE csp.workspace_id = ${wid}
        AND csp.competitor_id = ${numericId}
        AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at);
    `,
    sql`
      WITH scoped_edges AS (
        SELECT
          cgn.candidate_pin_id, cgn.seed_pin_id, cgn.title, cgn.image_url, cgn.dominant_color,
          cgn.saves, cgn.repins, cgn.domain, cgn.destination_url, cgn.creator_username, cgn.creator_name,
          cgn.provenance_engine,
          (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          ) AS is_same_account
        FROM competitor_seed_pins csp
        INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
        INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
        WHERE csp.workspace_id = ${wid}
          AND csp.competitor_id = ${numericId}
          AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
      )
      SELECT
        se.candidate_pin_id,
        MAX(se.title) AS title,
        MAX(se.image_url) AS image_url,
        MAX(se.dominant_color) AS dominant_color,
        MAX(se.saves)::bigint AS saves,
        MAX(se.repins)::bigint AS repins,
        MAX(se.domain) AS domain,
        MAX(se.destination_url) AS destination_url,
        BOOL_OR(se.is_same_account) AS is_same_account,
        MAX(se.creator_username) AS creator_username,
        MAX(se.creator_name) AS creator_name,
        MAX(se.provenance_engine) AS provenance_engine,
        COUNT(DISTINCT se.seed_pin_id)::int AS seed_overlap_count,
        ARRAY_AGG(DISTINCT se.seed_pin_id) AS originating_seeds
      FROM scoped_edges se
      WHERE (${searchPattern}::text IS NULL OR LOWER(COALESCE(se.title, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(se.creator_username, '')) LIKE ${searchPattern} ESCAPE '\\')
        AND (
          ${filter} = 'all' OR
          (${filter} = 'self_only' AND se.is_same_account = TRUE) OR
          (${filter} = 'rivals_only' AND se.is_same_account = FALSE)
        )
      GROUP BY se.candidate_pin_id
      HAVING COUNT(DISTINCT se.seed_pin_id) >= ${minOverlap}
      ORDER BY seed_overlap_count DESC, saves DESC NULLS LAST
      LIMIT ${limit} OFFSET ${offset};
    `,
    sql`
      WITH scoped_edges AS (
        SELECT
          cgn.candidate_pin_id, cgn.seed_pin_id, cgn.title, cgn.creator_username,
          (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          ) AS is_same_account
        FROM competitor_seed_pins csp
        INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
        INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
        WHERE csp.workspace_id = ${wid}
          AND csp.competitor_id = ${numericId}
          AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
      )
      SELECT COUNT(*)::int AS total
      FROM (
        SELECT se.candidate_pin_id
        FROM scoped_edges se
        WHERE (${searchPattern}::text IS NULL OR LOWER(COALESCE(se.title, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(se.creator_username, '')) LIKE ${searchPattern} ESCAPE '\\')
          AND (
            ${filter} = 'all' OR
            (${filter} = 'self_only' AND se.is_same_account = TRUE) OR
            (${filter} = 'rivals_only' AND se.is_same_account = FALSE)
          )
        GROUP BY se.candidate_pin_id
        HAVING COUNT(DISTINCT se.seed_pin_id) >= ${minOverlap}
      ) sub;
    `
  ]);

  const totalNodes = Number(statsRow?.total_nodes || 0);
  const selfNodes = Number(statsRow?.self_nodes || 0);
  const rivalNodes = Number(statsRow?.rival_nodes || 0);
  const retentionRate = totalNodes > 0 ? Number(((selfNodes / totalNodes) * 100).toFixed(1)) : 0;
  const leakageRate = totalNodes > 0 ? Number((100 - retentionRate).toFixed(1)) : 0;
  const total = Number(countRow?.total || 0);

  return {
    intersections: rows.map((r) => ({
      ...r,
      title: decodeHtmlEntities(r.title || ''),
      creator_name: r.creator_name ? decodeHtmlEntities(r.creator_name) : null,
      image_url: decodeSafeUrl(r.image_url),
      destination_url: decodeSafeUrl(r.destination_url),
      saves: Number(r.saves || 0),
      repins: Number(r.repins || 0),
      seed_overlap_count: Number(r.seed_overlap_count || 1)
    })),
    stats: {
      total_seeds: Number(statsRow?.total_seeds || 0),
      total_nodes: totalNodes,
      unique_candidates: Number(statsRow?.unique_candidates || 0),
      self_retention_nodes: selfNodes,
      rival_leakage_nodes: rivalNodes,
      retention_rate_pct: retentionRate,
      leakage_rate_pct: leakageRate,
      total_intersections: total
    },
    total,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(total / limit))
  };
}

/**
 * Fast live harvest for a single pin (Zone-A Authenticated with graceful Zero-Cookie fallback).
 */
export async function harvestSinglePinRelatedLive(sql, competitorId, pinId, options = {}) {
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('Valid pinId is required.');

  const [[comp], [metaPin]] = await Promise.all([
    sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`,
    sql`
      SELECT
        ump.title,
        ump.image_url,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM competitor_profiles cp_fs
            WHERE cp_fs.id = ${numericId} AND ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp_fs')}
          ) THEN ump.board_name
          ELSE NULL
        END AS board_name,
        ump.save_count
      FROM universal_master_pins ump
      WHERE ump.pin_id = ${cleanPin}
      LIMIT 1;
    `
  ]);
  const targetUsername = comp ? comp.username : '';

  const seedTitle = String(metaPin?.title || `Pin #${cleanPin}`);
  const seedImg = metaPin?.image_url || null;
  const seedBoard = metaPin?.board_name ? String(metaPin.board_name) : null;
  const seedSaves = Number(metaPin?.save_count || 0);

  await sql`
    INSERT INTO universal_master_pins (pin_id, creator_username, first_discovered_pillar)
    VALUES (${cleanPin}, ${targetUsername || null}, 'creator')
    ON CONFLICT (pin_id) DO NOTHING;
  `;

  await sql`
    INSERT INTO competitor_seed_pins (workspace_id, competitor_id, pin_id, title, image_url, board_name, save_count, last_crawled_at)
    VALUES (${wid}, ${numericId}, ${cleanPin}, ${seedTitle}, ${seedImg}, ${seedBoard}, ${seedSaves}, NOW())
    ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
      title = CASE WHEN EXCLUDED.title <> '' AND EXCLUDED.title NOT LIKE 'Pin #%' THEN EXCLUDED.title ELSE competitor_seed_pins.title END,
      image_url = COALESCE(EXCLUDED.image_url, competitor_seed_pins.image_url),
      board_name = COALESCE(EXCLUDED.board_name, competitor_seed_pins.board_name),
      save_count = GREATEST(competitor_seed_pins.save_count, EXCLUDED.save_count),
      last_crawled_at = NOW();
  `;

  const optionsObj = {
    pin_id: cleanPin,
    additional_fields: ['pin.gen_ai_topics'],
    context_pin_ids: [],
    context_near_dup_image_sigs: [],
    homefeed_source_sig: null,
    page_size: 24,
    search_query: '',
    source: 'deep_linking',
    top_level_source: 'deep_linking',
    top_level_source_depth: 1,
    is_pdp: false,
    client_tracking_params: 'CwABAAAAEDE0ODExNTU0MzQxNjE4ODgLAAcAAAAPdW5rbm93bi91bmtub3duAA'
  };

  const dataParam = JSON.stringify({ options: optionsObj, context: {} });
  const url = `https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=${encodeURIComponent(`/pin/${cleanPin}/`)}&data=${encodeURIComponent(dataParam)}`;

  const zoneRes = await fetchRelatedModulesWithZoneA(url, {
    pinId: cleanPin,
    sql,
    env: options.env || null,
    rawCookie: options.rawCookie,
    fetchImpl: options.fetchImpl,
    timeoutMs: 8000
  });
  if (!zoneRes.ok || !zoneRes.data) {
    throw new Error(`Pinterest returned HTTP ${zoneRes.status}`);
  }

  const resResponse = zoneRes.data?.resource_response || zoneRes.data;
  const items = resResponse?.data || [];

  const rawEdges = [];
  for (const item of items) {
    const isPin = item?.type === 'pin' || (item?.id && /^\d+$/.test(String(item.id)));
    if (!isPin) continue;

    const candId = String(item.id);
    if (candId === cleanPin) continue;

    const rawTitle = typeof item.title === 'string' ? item.title : (typeof item.grid_title === 'string' ? item.grid_title : '');
    const title = rawTitle;
    const rawSaves = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.aggregated_stats?.saves ?? item.save_count ?? null;
    const saves = (rawSaves !== null && rawSaves !== undefined && String(rawSaves).trim() !== '' && Number.isFinite(Number(rawSaves)))
      ? Math.max(0, Math.round(Number(rawSaves)))
      : null;
    const rawRepins = item.repin_count ?? item.repins ?? null;
    const repins = (rawRepins !== null && rawRepins !== undefined && String(rawRepins).trim() !== '' && Number.isFinite(Number(rawRepins)))
      ? Math.max(0, Math.round(Number(rawRepins)))
      : null;
    const meta = extractCreatorAndLinkMeta(item, { rawText: true });
    const img = item.images?.['236x']?.url || item.images?.['736x']?.url || item.images?.orig?.url || '';
    const rawColor = typeof item.dominant_color === 'string' ? item.dominant_color.trim() : '';
    const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor : null;

    rawEdges.push({
      seed_pin_id: cleanPin,
      candidate_pin_id: candId,
      title: title.slice(0, 500),
      image_url: img,
      dominant_color: dominantColor,
      saves,
      repins,
      domain: meta.domain,
      clean_domain: meta.clean_domain,
      destination_url: decodeSafeUrl(meta.destination_url),
      is_product: Boolean(item.is_product || item.commerce_product),
      creator_username: meta.creator_username,
      creator_name: meta.creator_name || null,
      provenance_engine: 'P2P_TWO_TOWER'
    });
  }

  let discoveredCount = 0;
  if (rawEdges.length > 0) {
    const { upsertedCount } = await upsertCandidateGraphEdges(sql, rawEdges, {
      mode: 'quick',
      chunkSize: 100,
      defaultSeedPinId: cleanPin
    });
    discoveredCount = upsertedCount;
  }

  return {
    ok: true,
    pin_id: cleanPin,
    discovered_count: discoveredCount,
    used_auth_cookie: Boolean(zoneRes.usedAuthCookie),
    used_guest_fallback: Boolean(zoneRes.usedGuestFallback)
  };
}

/**
 * Audit Sweep Now: refreshes creator profile, syncs boards, and audits inventory totals.
 * Clean-slate: zero `reEvaluateCompetitorPins`, uses `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX`.
 */
export async function auditSweepCompetitor(sql, competitorIdOrUsername, options = {}) {
  const numericId = await resolveNumericCompetitorId(sql, competitorIdOrUsername);
  let cleanUsername = null;
  if (numericId) {
    const [comp] = await sql`SELECT username FROM competitor_profiles WHERE id = ${numericId};`;
    cleanUsername = comp ? comp.username : null;
  } else {
    cleanUsername = normalizePinterestUsername(competitorIdOrUsername);
  }

  if (!cleanUsername) {
    return { ok: false, error: 'Valid competitor ID or username is required.' };
  }

  const auditReport = {
    competitor_id: numericId,
    username: cleanUsername,
    profile_updated: false,
    boards_synced: 0,
    monotonic_dips_healed: 0,
    total_pins_inventory: 0,
    total_destination_urls: 0,
    audited_at: new Date().toISOString()
  };

  const effectiveCookie = typeof options?.cookie === 'string' ? options.cookie : '';
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const parsedWid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;

  try {
    const profileRes = await syncCompetitorProfile(sql, cleanUsername, effectiveCookie, {
      ...(parsedWid !== null ? { workspaceId: parsedWid } : {})
    });
    if (profileRes?.pruned) {
      return {
        ok: true,
        pruned: true,
        deleted: true,
        username: cleanUsername,
        profile: profileRes
      };
    }
    if (profileRes && (profileRes.ok || profileRes.id || profileRes.username)) {
      auditReport.profile_updated = true;
      auditReport.profile = profileRes.profile || profileRes;
    }
  } catch (err) {
    console.warn('[auditSweep] syncCompetitorProfile notice:', err.message);
  }

  if (numericId) {
    try {
      const boardRes = await syncCompetitorBoards(sql, numericId, cleanUsername, effectiveCookie);
      auditReport.boards_synced = boardRes?.synced_boards_count || boardRes?.synced || 0;
    } catch (err) {
      console.warn('[auditSweep] syncCompetitorBoards notice:', err.message);
    }

    const [{ count: pinCount }] = await sql`
      SELECT COUNT(*)::int AS count FROM competitor_board_pins WHERE competitor_id = ${numericId};
    `;
    auditReport.total_pins_inventory = pinCount;

    const [{ count: urlCount }] = await sql`
      SELECT COUNT(DISTINCT ump.destination_url)::int AS count
      FROM competitor_board_pins cbp
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${numericId}
        AND ump.destination_url IS NOT NULL
        AND ump.destination_url <> ''
        AND NOT (
          COALESCE(
            NULLIF(LOWER(BTRIM(ump.clean_domain)), ''),
            REGEXP_REPLACE(LOWER(COALESCE(ump.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
          ) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        );
    `;
    auditReport.total_destination_urls = urlCount;
  }

  return {
    ok: true,
    ...auditReport,
    message: `Audit sweep successfully completed for @${cleanUsername}: Profile refreshed, ${auditReport.boards_synced} boards synced, ${auditReport.total_pins_inventory} pins audited.`
  };
}
