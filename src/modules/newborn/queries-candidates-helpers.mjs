/**
 * src/modules/newborn/queries-candidates-helpers.mjs
 *
 * Extracted formatting, filter normalization, and sort-order helpers for
 * `queries-candidates.mjs` & `inbox-service.mjs` (`< 150 LOC`).
 *
 * Strictly enforces workspace-anchored velocity: NEVER synthesizes `save_count / age_days`
 * or `repin_count / age_days` fallbacks when genuine multi-day snapshot velocity is absent.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireAnnotations, sanitizeWireMetadata, formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import {
  sanitizeNewbornOptionalUrl,
  sanitizeNewbornWireMetadata,
  sanitizePromotedDestinationsWire
} from './surface-normalizers-helpers.mjs';

export function normalizeLinkFilter(linkFilter, linklessOnly) {
  const raw = String(linkFilter || '').trim().toLowerCase();
  if (raw === 'linkless' || raw === 'no_link' || raw === 'without_link') return 'linkless';
  if (raw === 'linked' || raw === 'has_link' || raw === 'with_link') return 'linked';
  if (raw === 'all') return 'all';
  if (linklessOnly === true || linklessOnly === 'true') return 'linkless';
  return 'all';
}

const NEWBORN_BOARDS_SURFACES = Object.freeze(['boards', 'fresh_boards', 'board_more_ideas', 'board_feed']);
const NEWBORN_SEARCH_SURFACES = Object.freeze(['search', 'pin_serp_capsules']);
const NEWBORN_IDEA_SURFACES = Object.freeze(['idea_page', 'ideas_feeds']);
const NEWBORN_RELATED_SURFACES = Object.freeze(['related_pins', 'related_pin_snowball']);
const NEWBORN_TRENDS_SURFACES = Object.freeze(['trends', 'growing_trends']);

const NEWBORN_SURFACE_ALIAS_GROUPS = new Map([
  ['boards', NEWBORN_BOARDS_SURFACES],
  ['fresh_boards', NEWBORN_BOARDS_SURFACES],
  ['board_more_ideas', NEWBORN_BOARDS_SURFACES],
  ['search', NEWBORN_SEARCH_SURFACES],
  ['pin_serp_capsules', NEWBORN_SEARCH_SURFACES],
  ['idea_page', NEWBORN_IDEA_SURFACES],
  ['ideas_feeds', NEWBORN_IDEA_SURFACES],
  ['related_pins', NEWBORN_RELATED_SURFACES],
  ['related_pin_snowball', NEWBORN_RELATED_SURFACES],
  ['trends', NEWBORN_TRENDS_SURFACES],
  ['growing_trends', NEWBORN_TRENDS_SURFACES]
]);

function expandNewbornSurfaceFilter(rawSurface) {
  if (rawSurface === null || rawSurface === undefined) return [];
  if (typeof rawSurface !== 'string' && typeof rawSurface !== 'number') return [];
  const normalized = String(rawSurface).trim().toLowerCase();
  if (!normalized || normalized === 'all') return [];
  const group = NEWBORN_SURFACE_ALIAS_GROUPS.get(normalized);
  return group ? [...group] : [normalized];
}

export function buildNewbornSurfaceWhereSql(sql, rawSurface, { includeRunAlias = false } = {}) {
  const surfaces = expandNewbornSurfaceFilter(rawSurface);
  if (surfaces.length === 0) return sql`TRUE`;
  if (includeRunAlias) {
    return sql`(wnp.first_surface = ANY(${surfaces}::text[]) OR wnp.discovered_surfaces ?| ${surfaces}::text[] OR nrc.surface = ANY(${surfaces}::text[]) OR COALESCE(nrc.surfaces, '[]'::jsonb) ?| ${surfaces}::text[])`;
  }
  return sql`(wnp.first_surface = ANY(${surfaces}::text[]) OR wnp.discovered_surfaces ?| ${surfaces}::text[])`;
}

/**
 * Formats a joined `workspace_newborn_pins + universal_master_pins` row for API responses.
 * Preserves `null` on Day 1 within the workspace (zero synthetic `count / age_days` fabrication).
 */
export function enrichCandidateRow(row) {
  if (!row || typeof row !== 'object') return row;
  const cleanMeta = sanitizeNewbornWireMetadata(row.metadata, { stripForbiddenPinKeys: true });
  const meta = (cleanMeta && typeof cleanMeta === 'object') ? cleanMeta : {};
  const matchedQueries = Array.isArray(row.run_matched_queries) && row.run_matched_queries.length > 0
    ? row.run_matched_queries
    : (Array.isArray(row.matched_queries) && row.matched_queries.length > 0
        ? row.matched_queries
        : (row.seed_query ? [String(row.seed_query).trim().toLowerCase()] : []));

  const runSurface = row.run_surface && String(row.run_surface).toLowerCase() !== 'pin_resource' ? row.run_surface : null;
  const rawRunSurfaces = Array.isArray(row.run_surfaces) ? row.run_surfaces : [];
  const rawDiscoveredSurfaces = Array.isArray(row.discovered_surfaces) ? row.discovered_surfaces : [];
  const cleanSurfaces = Array.from(new Set([
    ...rawRunSurfaces,
    ...rawDiscoveredSurfaces,
    ...(runSurface ? [runSurface] : []),
    ...(row.first_surface ? [row.first_surface] : [])
  ].map((s) => String(s || '').trim()).filter((s) => s && s.toLowerCase() !== 'pin_resource')));

  const dailySaveVelocity = toNullableNumber(row.daily_save_velocity ?? row.save_per_day);
  const dailyRepinVelocity = toNullableNumber(row.daily_repin_velocity ?? row.repin_per_day);
  const deltaSaves24h = toNullableNumber(row.delta_saves_24h);
  const deltaRepins24h = toNullableNumber(row.delta_repins_24h);
  const creatorAttr = (row.creator_attribution && typeof row.creator_attribution === 'object') ? row.creator_attribution : null;
  const resolvedProfileStatus = creatorAttr?.profile_status ?? row.creator_profile_status ?? null;
  const rawCreatorHasStudio = typeof creatorAttr?.has_creator_studio === 'boolean'
    ? creatorAttr.has_creator_studio
    : (typeof row.creator_has_studio === 'boolean'
        ? row.creator_has_studio
        : Boolean(row.competitor_id && !row.creator_deleted_at && (resolvedProfileStatus === null || resolvedProfileStatus === 'active')));

  return {
    ...row,
    title: row.title != null ? decodeHtmlEntities(row.title) : row.title,
    description: row.description != null ? decodeHtmlEntities(row.description) : row.description,
    alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : row.alt_text,
    image_url: sanitizeNewbornOptionalUrl(row.image_url),
    destination_url: sanitizeNewbornOptionalUrl(row.destination_url),
    metadata: cleanMeta,
    crossover_blueprint: row.crossover_blueprint != null ? sanitizeWireMetadata(row.crossover_blueprint) : row.crossover_blueprint,
    ...(row.promoted_destinations !== undefined ? { promoted_destinations: sanitizePromotedDestinationsWire(row.promoted_destinations) } : {}),
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : row.board_name,
    discovery_board_name: row.discovery_board_name != null ? decodeHtmlEntities(row.discovery_board_name) : null,
    discovery_board_url: formatPinterestBoardUrl(row.discovery_board_url || '') || null,
    pin_board_name: row.pin_board_name != null ? decodeHtmlEntities(row.pin_board_name) : null,
    pin_board_url: formatPinterestBoardUrl(row.pin_board_url || '') || null,
    visual_annotations: Array.isArray(row.visual_annotations) ? sanitizeWireAnnotations(row.visual_annotations) : [],
    discovered_surfaces: cleanSurfaces,
    run_surfaces: rawRunSurfaces.filter((s) => s && String(s).toLowerCase() !== 'pin_resource'),
    run_surface: runSurface,
    effective_surface: runSurface || cleanSurfaces[0] || row.first_surface || null,
    matched_queries: matchedQueries,
    cluster_hit_count: matchedQueries.length,
    board_url: formatPinterestBoardUrl(row.board_url || '') || null,
    save_count: toNullableNumber(row.save_count),
    repin_count: toNullableNumber(row.repin_count),
    comment_count: toNullableNumber(row.comment_count),
    share_count: toNullableNumber(row.share_count),
    reaction_count: toNullableNumber(row.reaction_count),
    golden_score: toNullableNumber(row.golden_score),
    age_days: toNullableNumber(row.age_days),
    daily_save_velocity: dailySaveVelocity,
    daily_repin_velocity: dailyRepinVelocity,
    save_per_day: dailySaveVelocity,
    repin_per_day: dailyRepinVelocity,
    delta_saves_24h: deltaSaves24h,
    delta_repins_24h: deltaRepins24h,
    last_polled_at: row.last_polled_at || null,
    caught_age_days: toNullableNumber(row.caught_age_days),
    ...(creatorAttr ? { creator_attribution: creatorAttr } : {}),
    creator_has_studio: Boolean(rawCreatorHasStudio && resolvedProfileStatus !== 'personal' && resolvedProfileStatus !== 'removed_404'),
    creator_profile_status: resolvedProfileStatus,
    creator_domain_verified: Boolean(
      row.creator_domain_verified ??
      (meta.domain_verified === true || meta.creator_domain_verified === true)
    ),
    effective_creator_followers: row.effective_creator_followers ?? meta.effective_creator_followers ?? meta.pinner_followers ?? null,
    pinner_followers: row.pinner_followers ?? meta.pinner_followers ?? null,
    pinner_pin_count: row.pinner_pin_count ?? meta.pinner_pin_count ?? meta.creator_pin_count ?? null,
    creator_monthly_reach: row.creator_monthly_reach ?? meta.creator_monthly_reach ?? null,
    creator_profile_views: row.creator_profile_views ?? meta.creator_profile_views ?? null,
    creator_pin_count: row.creator_pin_count ?? meta.creator_pin_count ?? meta.pinner_pin_count ?? null,
    board_pin_count: row.board_pin_count ?? meta.board_pin_count ?? null,
    board_follower_count: row.board_follower_count ?? meta.board_follower_count ?? null
  };
}

export function buildCandidateOrderBySql(sql, sort, hasRunId) {
  if (sort === 'cluster_hits' || sort === 'cluster_overlap') {
    return hasRunId
      ? sql`ORDER BY jsonb_array_length(COALESCE(nrc.matched_queries, '[]'::jsonb)) DESC, ump.repin_count DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`
      : sql`ORDER BY ump.repin_count DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (sort === 'repin_velocity' || sort === 'repin_per_day') return sql`ORDER BY ws_vel.daily_repin_velocity DESC NULLS LAST, ws_vel.daily_save_velocity DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'save_velocity' || sort === 'save_per_day') return sql`ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'saves' || sort === 'save_count') return sql`ORDER BY ump.save_count DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'repins_asc') return sql`ORDER BY ump.repin_count ASC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'fresh' || sort === 'age_days' || sort === 'age_asc') return sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'age_desc' || sort === 'oldest') return sql`ORDER BY ump.created_at_pinterest ASC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'recent') return sql`ORDER BY wnp.first_seen_at DESC, wnp.pin_id ASC`;
  if (sort === 'shares' || sort === 'share_count') return sql`ORDER BY ump.share_count DESC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'golden_score') return sql`ORDER BY wnp.golden_score DESC, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  return sql`ORDER BY ump.repin_count DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
}
