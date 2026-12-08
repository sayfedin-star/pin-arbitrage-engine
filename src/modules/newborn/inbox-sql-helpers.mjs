/**
 * src/modules/newborn/inbox-sql-helpers.mjs
 *
 * SQL Filter/Sort Builders & Wire Item Formatter for Folder Newborn Inbox (`< 170 LOC`).
 * Pure helper leaf imported by `src/modules/newborn/inbox-service.mjs`.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import {
  formatPinterestBoardUrl,
  sanitizeNewbornOptionalUrl,
  sanitizeNewbornWireMetadata,
  sanitizePromotedDestinationsWire
} from './surface-normalizers-helpers.mjs';
import {
  parseFiniteOrNull,
  normalizeLinkFilter,
  buildNewbornSurfaceWhereSql
} from './queries-candidates-helpers.mjs';

const VALID_STAGES = new Set(['discovered', 'watchlist', 'promoted', 'discarded']);

export function parsePositiveIntOrThrow(val, label = 'folderId') {
  const n = (typeof val === 'number' || typeof val === 'string') ? Number(val) : NaN;
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error(`Valid positive integer ${label} is required.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  return n;
}

export function normalizeInboxFilters(raw = {}, defaultStage = 'discovered') {
  const rawStage = toSafePrimitiveString(raw.stage ?? defaultStage ?? 'discovered').trim().toLowerCase();
  const stage = rawStage === 'all' ? 'all' : (VALID_STAGES.has(rawStage) ? rawStage : defaultStage);
  const minSaves = parseFiniteOrNull(raw.minSaves ?? raw.min_saves);
  const minRepins = parseFiniteOrNull(raw.minRepins ?? raw.min_repins);
  const maxAgeDays = parseFiniteOrNull(raw.maxAgeDays ?? raw.max_age_days);
  const linkFilter = normalizeLinkFilter(raw.linkFilter ?? raw.link_filter, raw.linklessOnly ?? raw.linkless_only);
  const rawSurface = toSafePrimitiveString(raw.surface).trim().toLowerCase();
  const surface = rawSurface && rawSurface !== 'all' ? rawSurface : null;
  const rawQ = toSafePrimitiveString(raw.q ?? raw.search).trim().toLowerCase();
  const searchPattern = rawQ ? `%${escapeSqlWildcards(rawQ)}%` : null;
  return { stage, minSaves, minRepins, maxAgeDays, linkFilter, surface, searchPattern };
}

export function buildInboxWhereSql(sql, wid, fid, filters, { excludeDiscardedWhenAll = false } = {}) {
  const { stage, minSaves, minRepins, maxAgeDays, linkFilter, surface, searchPattern } = filters;
  const stageFilter = stage === 'all' ? null : stage;
  return sql`
    wnp.workspace_id = ${wid}
    AND wnp.folder_id = ${fid}
    AND (${stageFilter}::text IS NULL OR wnp.stage = ${stageFilter})
    AND (${excludeDiscardedWhenAll && stage === 'all'}::boolean = FALSE OR wnp.stage <> 'discarded')
    AND (${minSaves}::double precision IS NULL OR ump.save_count >= ${minSaves})
    AND (${minRepins}::double precision IS NULL OR ump.repin_count >= ${minRepins})
    AND (${maxAgeDays}::double precision IS NULL OR (ump.created_at_pinterest IS NOT NULL AND EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0 <= ${maxAgeDays}))
    AND (
      ${linkFilter}::text = 'all'
      OR (${linkFilter}::text = 'linkless' AND ump.is_linkless = TRUE)
      OR (${linkFilter}::text = 'linked' AND ump.is_linkless = FALSE)
    )
    AND ${buildNewbornSurfaceWhereSql(sql, surface)}
    AND (
      ${searchPattern}::text IS NULL
      OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(ump.board_name, wnp.discovery_board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.seed_query, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR wnp.pin_id LIKE ${searchPattern} ESCAPE '\\'
    )
  `;
}

export function buildInboxOrderBySql(sql, sort) {
  const s = String(sort || 'golden_score').trim().toLowerCase();
  if (s === 'repins' || s === 'repin_count') {
    return sql`ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (s === 'saves' || s === 'save_count') {
    return sql`ORDER BY ump.save_count DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (s === 'fresh' || s === 'age_days' || s === 'age_asc') {
    return sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (s === 'recent' || s === 'first_seen_at') {
    return sql`ORDER BY wnp.first_seen_at DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (s === 'outlier_ratio' || s === 'outlier') {
    return sql`ORDER BY wnp.outlier_ratio DESC NULLS LAST, wnp.golden_score DESC NULLS LAST, wnp.pin_id ASC`;
  }
  return sql`ORDER BY wnp.golden_score DESC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
}

export function formatInboxItem(row) {
  const cleanMeta = sanitizeNewbornWireMetadata(row.metadata);
  const meta = cleanMeta && typeof cleanMeta === 'object' ? cleanMeta : {};
  return {
    ...row,
    title: row.title != null ? decodeHtmlEntities(row.title) : null,
    description: row.description != null ? decodeHtmlEntities(row.description) : null,
    ...(row.alt_text !== undefined ? { alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : null } : {}),
    image_url: sanitizeNewbornOptionalUrl(row.image_url),
    destination_url: sanitizeNewbornOptionalUrl(row.destination_url),
    metadata: cleanMeta,
    ...(row.crossover_blueprint !== undefined ? { crossover_blueprint: row.crossover_blueprint != null ? sanitizeNewbornWireMetadata(row.crossover_blueprint) : null } : {}),
    ...(row.promoted_destinations !== undefined ? { promoted_destinations: sanitizePromotedDestinationsWire(row.promoted_destinations) } : {}),
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : null,
    discovery_board_name: row.discovery_board_name != null ? decodeHtmlEntities(row.discovery_board_name) : null,
    board_url: formatPinterestBoardUrl(row.board_url || ''),
    discovery_board_url: formatPinterestBoardUrl(row.discovery_board_url || ''),
    ...(row.pin_board_url !== undefined ? { pin_board_url: formatPinterestBoardUrl(row.pin_board_url || '') } : {}),
    visual_annotations: Array.isArray(row.visual_annotations) ? sanitizeWireAnnotations(row.visual_annotations) : [],
    effective_creator_followers: meta.effective_creator_followers ?? meta.pinner_followers ?? null,
    pinner_pin_count: meta.pinner_pin_count ?? meta.creator_pin_count ?? null
  };
}
