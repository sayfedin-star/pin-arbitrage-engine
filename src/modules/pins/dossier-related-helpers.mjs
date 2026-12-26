/**
 * src/modules/pins/dossier-related-helpers.mjs
 *
 * Pure formatting, sorting, and summary helpers for `dossier-related.mjs` (`< 220 LOC`).
 */

import { parseJsonArray } from '../../utils.mjs';
import { toNullableNumber as toNullableNum } from '../../lib/validators.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

const VALID_RELATED_SORTS = new Set(['extracted', 'velocity', 'saves', 'repins', 'age', 'newest', 'oldest', 'domain']);

export function toIsoOrNull(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const normalizeComparableText = (val) => String(val || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const round1 = (n) => Math.round(Number(n) * 10) / 10;

function cleanDistinctOcrText(rawOcr, title) {
  if (!rawOcr) return null;
  const decoded = decodeHtmlEntities(String(rawOcr)).trim();
  if (!decoded || isAiVisionCaptionTitle(decoded)) return null;
  const normTitle = normalizeComparableText(title);
  if (normTitle && normalizeComparableText(decoded) === normTitle) return null;
  return decoded;
}

export function normalizeRelatedSort(rawSort, rawDir) {
  const s = String(rawSort || 'extracted').trim().toLowerCase();
  const sort = VALID_RELATED_SORTS.has(s) ? s : 'extracted';
  const d = String(rawDir || '').trim().toLowerCase();
  const defaultDir = (sort === 'age' || sort === 'oldest' || sort === 'domain') ? 'asc' : 'desc';
  const dir = (d === 'asc' || d === 'desc') ? d : defaultDir;
  return { sort, dir };
}

export function buildRelatedOrderBySql(sql, sort, dir) {
  const asc = dir === 'asc';
  switch (sort) {
    case 'velocity':
      return asc
        ? sql`sort_velocity ASC NULLS LAST, save_count ASC NULLS LAST, candidate_pin_id ASC`
        : sql`sort_velocity DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`;
    case 'saves':
      return asc
        ? sql`save_count ASC NULLS LAST, extracted_at DESC NULLS LAST, candidate_pin_id ASC`
        : sql`save_count DESC NULLS LAST, extracted_at DESC NULLS LAST, candidate_pin_id ASC`;
    case 'repins':
      return asc
        ? sql`repin_count ASC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`
        : sql`repin_count DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`;
    case 'age':
      return asc
        ? sql`age_days ASC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`
        : sql`age_days DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`;
    case 'newest':
      return sql`pin_created_at DESC NULLS LAST, extracted_at DESC NULLS LAST, candidate_pin_id ASC`;
    case 'oldest':
      return sql`pin_created_at ASC NULLS LAST, extracted_at DESC NULLS LAST, candidate_pin_id ASC`;
    case 'domain':
      return asc
        ? sql`LOWER(NULLIF(BTRIM(domain), '')) ASC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`
        : sql`LOWER(NULLIF(BTRIM(domain), '')) DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`;
    case 'extracted':
    default:
      return asc
        ? sql`extracted_at ASC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`
        : sql`extracted_at DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC`;
  }
}

export function formatRelatedPinRow(row) {
  const candidatePinId = String(row.candidate_pin_id || row.pin_id || '');
  const title = row.title ? decodeHtmlEntities(String(row.title)) : '';
  const destUrl = row.destination_url ? (sanitizeDestinationUrl(String(row.destination_url)) || '') : '';
  const cleanDomain = normalizeCleanDomain(row.clean_domain || row.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destUrl
  }) || null;
  const isLinkless = row.is_linkless === true || (!destUrl && !cleanDomain);
  const saveCount = toNullableNum(row.save_count);
  const pinCreatedAt = toIsoOrNull(row.pin_created_at ?? row.created_at_pinterest);
  const rawAgeDays = toNullableNum(row.age_days);
  const ageDays = rawAgeDays !== null
    ? rawAgeDays
    : (pinCreatedAt ? Math.max(0, round1((Date.now() - Date.parse(pinCreatedAt)) / 86_400_000)) : null);

  const rawVerifiedVel = toNullableNum(row.daily_save_velocity);
  const isDay1Blocked = row.is_day1_blocked === true;
  let dailySaveVelocity = null;
  let velocitySource = null;
  if (row.has_ws_vel === true && rawVerifiedVel !== null) {
    dailySaveVelocity = round1(rawVerifiedVel);
    velocitySource = 'verified_24h';
  } else if (row.has_ws_vel === undefined && rawVerifiedVel !== null && !isDay1Blocked) {
    dailySaveVelocity = round1(rawVerifiedVel);
    velocitySource = row.velocity_source || 'verified_24h';
  }

  const trackedCampaigns = parseJsonArray(row.tracked_campaigns)
    .filter((c) => c && Number.isInteger(Number(c.folder_id)) && Number(c.folder_id) > 0)
    .map((c) => ({
      folder_id: Number(c.folder_id),
      name: decodeHtmlEntities(String(c.name || c.folder_name || `Campaign #${c.folder_id}`)).trim()
    }));
  const isWatchlisted = Boolean(row.is_watchlisted);
  const isTracked = Boolean(isWatchlisted || trackedCampaigns.length > 0 || row.is_tracked || row.in_campaign_tracked);

  return {
    candidate_pin_id: candidatePinId,
    pin_id: candidatePinId,
    seed_pin_id: String(row.seed_pin_id || ''),
    title,
    ocr_text: cleanDistinctOcrText(row.ocr_text, title),
    image_url: row.image_url ? (sanitizeHttpUrl(String(row.image_url)) || '') : '',
    dominant_color: row.dominant_color || '#888888',
    aspect_ratio: toNullableNum(row.aspect_ratio),
    save_count: saveCount,
    repin_count: toNullableNum(row.repin_count),
    save_rate: toNullableNum(row.save_rate),
    daily_save_velocity: dailySaveVelocity,
    velocity_source: velocitySource,
    is_day1_baseline: Boolean(isDay1Blocked && (row.has_dossier || isTracked)),
    domain: isLinkless ? '' : (cleanDomain || ''),
    clean_domain: isLinkless ? null : cleanDomain,
    destination_url: destUrl,
    is_linkless: isLinkless,
    is_product: Boolean(row.is_product),
    is_video: Boolean(row.is_video),
    creation_method: row.creation_method || null,
    creator_username: row.creator_username || null,
    creator_name: row.creator_name ? decodeHtmlEntities(String(row.creator_name)) : null,
    pin_created_at: pinCreatedAt,
    created_at_pinterest: pinCreatedAt,
    age_days: ageDays,
    extracted_at: toIsoOrNull(row.extracted_at),
    in_newborn_inbox: Boolean(row.in_newborn_inbox),
    newborn_stage: row.newborn_stage || null,
    has_dossier: Boolean(row.has_dossier),
    is_watchlisted: isWatchlisted,
    is_tracked: isTracked,
    tracked_campaigns: trackedCampaigns
  };
}

export function formatReverseEdgeRow(row) {
  const seedTitle = row.seed_title ? decodeHtmlEntities(String(row.seed_title)) : '';
  return {
    seed_pin_id: String(row.seed_pin_id || ''),
    candidate_pin_id: String(row.candidate_pin_id || ''),
    seed_title: seedTitle,
    seed_image_url: row.seed_image_url ? (sanitizeHttpUrl(String(row.seed_image_url)) || '') : '',
    seed_dominant_color: row.seed_dominant_color || '#888888',
    seed_save_count: toNullableNum(row.seed_save_count),
    seed_domain: row.seed_is_linkless ? null : (row.seed_domain || null),
    seed_is_linkless: Boolean(row.seed_is_linkless),
    ocr_text: cleanDistinctOcrText(row.ocr_text, seedTitle),
    extracted_at: toIsoOrNull(row.extracted_at),
    has_dossier: Boolean(row.has_dossier)
  };
}

export function buildEmptyRelatedSummary() {
  return {
    total_extracted: 0,
    fresh_30d_count: 0,
    linked_count: 0,
    linkless_count: 0,
    unique_domains_count: 0,
    tracked_count: 0,
    top_saves: null,
    top_velocity: null
  };
}

export function computeSummaryFromNodes(nodes, total, liveFresh30dCount, dbStats = null) {
  let linkedCount = 0;
  let linklessCount = 0;
  let trackedCount = 0;
  let topSaves = null;
  let topVelocity = null;
  const domainSet = new Set();

  for (const n of nodes) {
    if (n.is_linkless) linklessCount += 1;
    else linkedCount += 1;
    if (!n.is_linkless && n.clean_domain) domainSet.add(n.clean_domain.toLowerCase());
    if (n.is_tracked) trackedCount += 1;
    const sc = toNullableNum(n.save_count);
    if (sc !== null && (topSaves === null || sc > topSaves)) topSaves = sc;
    const vel = toNullableNum(n.daily_save_velocity);
    if (vel !== null && (topVelocity === null || vel > topVelocity)) topVelocity = vel;
  }

  const hasDbStats = dbStats && dbStats.linked_count !== undefined && dbStats.linked_count !== null;
  const dbTopSaves = hasDbStats ? toNullableNum(dbStats.top_saves) : null;
  const resolvedTopSaves = dbTopSaves !== null
    ? (topSaves !== null ? Math.max(topSaves, dbTopSaves) : dbTopSaves)
    : topSaves;
  const dbTopVelocity = hasDbStats ? toNullableNum(dbStats.top_velocity) : null;
  const resolvedTopVelocity = dbTopVelocity !== null
    ? round1(topVelocity !== null ? Math.max(topVelocity, dbTopVelocity) : dbTopVelocity)
    : (topVelocity !== null ? round1(topVelocity) : null);

  return {
    total_extracted: total,
    fresh_30d_count: liveFresh30dCount,
    linked_count: hasDbStats ? Math.max(0, Number(dbStats.linked_count) || 0) : linkedCount,
    linkless_count: hasDbStats ? Math.max(0, Number(dbStats.linkless_count) || 0) : linklessCount,
    unique_domains_count: hasDbStats ? Math.max(0, Number(dbStats.unique_domains_count) || 0) : domainSet.size,
    tracked_count: hasDbStats ? Math.max(0, Number(dbStats.tracked_count) || 0) : trackedCount,
    top_saves: resolvedTopSaves,
    top_velocity: resolvedTopVelocity
  };
}
