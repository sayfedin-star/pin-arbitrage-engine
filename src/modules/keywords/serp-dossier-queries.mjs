/**
 * src/modules/keywords/serp-dossier-queries.mjs
 *
 * Extracted Keyword SERP Dossier read SQL helpers & process-local cache (`<= 180 NL`, 0 SCCs)
 * keeping `serp-dossier-service.mjs` comfortably below `<= 350 NL`.
 */

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { sanitizeExpansionRow } from './expansion-mappers.mjs';

export const serpDossierCache = registerWorkspaceCache(
  'serpDossierCache',
  new TtlSingleflightCache({ maxEntries: 150, maxBytes: 16 * 1024 * 1024, defaultTtlMs: 12_000 }),
  {
    scope: 'keywords',
    epochScopes: ['keywords', 'folders', 'pins', 'newborn', 'domains', 'taxonomy'],
    scopeResolver: (key) => {
      const m = /^ws:\d+:kw:(\d+)(?::|$)/.exec(String(key || ''));
      return m
        ? ['keywords_ws', `kw_k_${m[1]}`, 'pins_ws', 'newborn_ws', 'domains', 'taxonomy_ws']
        : ['keywords', 'keywords_ws', 'pins', 'newborn', 'domains', 'taxonomy'];
    },
    workspaceScoped: true,
    keywordScoped: true
  }
);

export async function queryWorkspaceAnchoredActiveSerpPins(sql, { wid, kid }) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'active_ksp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ksp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  return await sql`
    WITH active_ksp AS (
      SELECT
        ksp.pin_id, ksp.keyword_id,
        ksp.rank_position, ksp.prev_rank_position, ksp.last_known_rank,
        ksp.best_auth_rank, ksp.best_auth_rank_at,
        ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
        ksp.best_guest_rank, ksp.best_guest_rank_at,
        ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at,
        ksp.missed_auth_days, ksp.auth_last_miss_date,
        ksp.missed_guest_days, ksp.guest_last_miss_date,
        ksp.serp_presence, ksp.first_seen_at, ksp.crawled_at, ksp.updated_at,
        ksp.is_displaced, ksp.vacuum_opportunity_score
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = FALSE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
        )
    ),
    ${anchorsCteSql}
    SELECT
      ksp.pin_id, ksp.keyword_id,
      ksp.rank_position, ksp.prev_rank_position, ksp.last_known_rank,
      ksp.best_auth_rank, ksp.best_auth_rank_at,
      ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
      ksp.best_guest_rank, ksp.best_guest_rank_at,
      ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at,
      ksp.missed_auth_days, ksp.auth_last_miss_date,
      ksp.missed_guest_days, ksp.guest_last_miss_date,
      ksp.serp_presence, ksp.first_seen_at,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.pin_status, ump.deleted_at,
      ump.is_linkless, ump.is_video, ump.is_product,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
      ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h, ws_vel.delta_repins_24h, ws_vel.is_day1_blocked,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest, ump.creation_method,
      ump.metadata, ksp.crawled_at, ksp.updated_at, ksp.is_displaced, ksp.vacuum_opportunity_score
    FROM active_ksp ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ksp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (ksp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')}
    ORDER BY COALESCE(ksp.rank_position, ksp.guest_rank_position + 1000, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank, 999) + 2000) ASC, ksp.guest_rank_position ASC NULLS LAST;
  `;
}

export async function getKeywordGuides(sql, keywordId, options = {}) {
  const kid = Number(keywordId);
  const workspaceId = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const rawRows = await sql`
    SELECT id, seed_keyword_id AS keyword_id, expanded_term AS term,
           COALESCE(NULLIF(display_label, ''), expanded_term) AS display_label,
           COALESCE(expansion_score, 0) AS score, COALESCE(NULLIF(dominant_color, ''), '#10b981') AS dominant_color,
           COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) AS display_order, discovered_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid} AND seed_keyword_id = ${kid} AND source_type IN ('serp_capsule', 'pin_graph_capsule')
    ORDER BY COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) ASC, expansion_score DESC;
  `;
  return (Array.isArray(rawRows) ? rawRows : []).map((g) => ({
    ...g, term: g.term != null ? decodeHtmlEntities(String(g.term)) : '',
    display_label: g.display_label != null ? decodeHtmlEntities(String(g.display_label)) : ''
  }));
}

export async function getKeywordUnresolvedGuestPins(sql, { wid, kid }) {
  const rows = await sql`
    SELECT
      workspace_id, keyword_id, image_signature,
      guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
      guest_seen_count, missed_guest_days, guest_last_miss_date, is_displaced, displaced_date,
      title, domain, clean_domain, destination_url, image_url,
      creator_username, board_name, save_count, repin_count, dominant_color,
      first_seen_at, last_seen_at
    FROM keyword_serp_guest_unresolved
    WHERE workspace_id = ${wid}
      AND keyword_id = ${kid}
      AND is_displaced = FALSE
    ORDER BY guest_rank_position ASC NULLS LAST, last_known_guest_rank ASC NULLS LAST, last_seen_at DESC
    LIMIT 100;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    ...r,
    title: r.title != null ? decodeHtmlEntities(String(r.title)) : null,
    board_name: r.board_name != null ? decodeHtmlEntities(String(r.board_name)) : null,
    destination_url: sanitizeHttpUrl(toSafePrimitiveString(r.destination_url)),
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url)),
    guest_rank_position: r.guest_rank_position != null ? Number(r.guest_rank_position) : null,
    guest_seen_count: Number(r.guest_seen_count || 1),
    serp_presence: 'guest_unresolved'
  }));
}

export async function queryKeywordExpansions(sql, { wid, kid }) {
  const rows = await sql`
    SELECT id, seed_keyword_id, seed_term, expanded_term,
           COALESCE(NULLIF(display_label, ''), expanded_term) AS display_label,
           source_type, search_volume, interest_id, idea_url, has_taxonomy,
           weekly_change, monthly_change, yearly_change, expansion_score,
           dominant_color, image_url, routing_status, metadata, discovered_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid} AND seed_keyword_id = ${kid} AND routing_status <> 'dismissed'
    ORDER BY expansion_score DESC, search_volume DESC NULLS LAST, id DESC LIMIT 250;
  `;
  return (Array.isArray(rows) ? rows : []).map(sanitizeExpansionRow);
}
