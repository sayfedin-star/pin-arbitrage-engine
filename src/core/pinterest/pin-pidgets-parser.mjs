/**
 * src/core/pinterest/pin-pidgets-parser.mjs
 *
 * Layer L2 pure leaf parser for `widgets.pinterest.com/v3/pidgets/pins/info/` items (`<= 180 NL`).
 * Preserves 10M+ ceiling sentinels uncapped via `{ preserveCeiling: true, cap: 0 }`,
 * decodes HTML entities, and sanitizes all URLs and hex colors.
 */

import {
  decodeHtmlEntities,
  decodeStoryPinCreatedAt,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  extractUsernameFromProfileUrl,
  normalizeDomain,
  parseCleanMetric,
  sanitizeHexColor
} from './pin-metrics.mjs';

const PIDGETS_METRIC_OPTS = { preserveCeiling: true, cap: 0 };

function isNonEmptyMetricRaw(v) {
  return v !== null && v !== undefined && (
    typeof v === 'number' ||
    (typeof v === 'string' && v.trim() !== '') ||
    (typeof v === 'object' && !Array.isArray(v) && (
      typeof v.count === 'number' || typeof v.count === 'string' ||
      typeof v.value === 'number' || typeof v.value === 'string'
    ))
  );
}

function parseOptionalPinnerCount(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

/**
 * Parses a single raw Pidgets pin JSON item into a canonical normalized pin object.
 * Returns `null` when the payload lacks a usable `id`.
 */
export function parsePidgetsPinRecord(pin) {
  if (!pin || !pin.id) return null;
  const idStr = toSafePrimitiveString(pin.id).trim();
  if (!idStr) return null;

  const rawSaves = (
    pin.aggregated_pin_data?.aggregated_stats?.saves ??
    pin.aggregated_stats?.saves ??
    pin.save_count ??
    null
  );
  const hasNonEmptyRawSaves = isNonEmptyMetricRaw(rawSaves);
  const saves = hasNonEmptyRawSaves ? parseCleanMetric(rawSaves, null, PIDGETS_METRIC_OPTS) : null;
  const hasExplicitSaves = hasNonEmptyRawSaves && saves !== null;

  const rawRepins = pin.repin_count ?? null;
  const hasNonEmptyRawRepins = isNonEmptyMetricRaw(rawRepins);
  const repins = hasNonEmptyRawRepins ? parseCleanMetric(rawRepins, null, PIDGETS_METRIC_OPTS) : null;

  const rawComments = pin.comment_count ?? pin.aggregated_pin_data?.comment_count ?? null;
  const comments = isNonEmptyMetricRaw(rawComments) ? parseCleanMetric(rawComments, null, PIDGETS_METRIC_OPTS) : null;

  const rawDone = pin.aggregated_pin_data?.aggregated_stats?.done ?? pin.aggregated_stats?.done ?? pin.done_count ?? null;
  const doneCount = isNonEmptyMetricRaw(rawDone) ? parseCleanMetric(rawDone, null, PIDGETS_METRIC_OPTS) : null;

  const storyPinId = toSafePrimitiveString(pin.story_pin_data_id || pin.story_pin_data?.id).trim() || null;
  const storyCreatedAt = storyPinId ? decodeStoryPinCreatedAt(storyPinId) : null;
  const rawCreated = toSafePrimitiveString(pin.created_at || pin.created_at_pinterest).trim();
  const parsedRawCreated = rawCreated ? (() => {
    const d = new Date(rawCreated);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  })() : null;
  const createdAt = storyCreatedAt || parsedRawCreated || null;

  const rawNative = pin.native_creator || pin.story_pin_data?.metadata?.native_creator || null;
  const nativeCreator = (rawNative && typeof rawNative === 'object' && !Array.isArray(rawNative))
    ? (() => {
        const u = extractUsernameFromProfileUrl(rawNative.profile_url, rawNative.username) || normalizePinterestUsername(rawNative.username) || '';
        const fn = decodeHtmlEntities(toSafePrimitiveString(rawNative.full_name || rawNative.display_name)).trim();
        return (u || fn) ? { username: u, full_name: fn } : null;
      })()
    : null;
  const domainOfficialUser = extractDomainOfficialUser(pin);

  const title = decodeHtmlEntities(
    toSafePrimitiveString(pin.title) ||
    toSafePrimitiveString(pin.story_pin_data?.metadata?.pin_title) ||
    toSafePrimitiveString(pin.rich_metadata?.title)
  ).trim();
  const description = decodeHtmlEntities(toSafePrimitiveString(pin.description)).trim();

  const link = sanitizeDestinationUrl(
    toSafePrimitiveString(pin.link) ||
    toSafePrimitiveString(pin.rich_metadata?.url) ||
    toSafePrimitiveString(pin.story_pin_data?.metadata?.link)
  );
  const domain = toSafePrimitiveString(pin.domain).trim() || (link ? normalizeDomain('', link) : '') || '';

  const rawStandardImageUrl =
    toSafePrimitiveString(pin.images?.['736x']?.url) ||
    toSafePrimitiveString(pin.story_pin_data?.pages?.[0]?.image?.images?.['736x']?.url) ||
    toSafePrimitiveString(pin.story_pin_data?.pages?.[0]?.image?.images?.originals?.url) ||
    toSafePrimitiveString(pin.images?.['564x']?.url) ||
    toSafePrimitiveString(pin.images?.['236x']?.url);
  const standardImageUrl = sanitizeHttpUrl(rawStandardImageUrl);
  const hdImageUrl = standardImageUrl
    ? standardImageUrl.replace(/\/(236x|474x|564x|736x)\//, '/1200x/')
    : '';

  const resolvedPinnerUsername = extractUsernameFromProfileUrl(pin.pinner?.profile_url, pin.pinner?.username);
  const pinner = pin.pinner ? {
    id: toSafePrimitiveString(pin.pinner.id),
    username: resolvedPinnerUsername,
    full_name: decodeHtmlEntities(toSafePrimitiveString(pin.pinner.full_name)),
    profile_url: sanitizeHttpUrl(toSafePrimitiveString(pin.pinner.profile_url), { pinterestBase: true }),
    follower_count: parseOptionalPinnerCount(pin.pinner.follower_count),
    pin_count: parseOptionalPinnerCount(pin.pinner.pin_count),
    about: decodeHtmlEntities(toSafePrimitiveString(pin.pinner.about)),
    image_small_url: sanitizeHttpUrl(toSafePrimitiveString(pin.pinner.image_small_url))
  } : null;

  const board = pin.board ? {
    id: toSafePrimitiveString(pin.board.id),
    name: decodeHtmlEntities(toSafePrimitiveString(pin.board.name)),
    url: sanitizeHttpUrl(toSafePrimitiveString(pin.board.url), { pinterestBase: true }),
    pin_count: parseOptionalPinnerCount(pin.board.pin_count) ?? 0,
    follower_count: parseOptionalPinnerCount(pin.board.follower_count) ?? 0,
    description: decodeHtmlEntities(toSafePrimitiveString(pin.board.description))
  } : null;

  return {
    pin_id: idStr,
    id: idStr,
    story_pin_id: storyPinId,
    created_at: createdAt,
    created_at_pinterest: createdAt,
    saves,
    save_count: saves,
    has_explicit_saves: hasExplicitSaves,
    repins,
    repin_count: repins,
    has_explicit_repins: repins !== null,
    done_count: doneCount,
    _repin_source: 'pidgets',
    comments,
    comment_count: comments,
    title,
    description,
    domain,
    destination_url: link,
    link,
    dominant_color: pin.dominant_color ? sanitizeHexColor(pin.dominant_color, '#888888') : null,
    image_url: standardImageUrl,
    image_hd_url: hdImageUrl,
    images: pin.images || {},
    creator_username: resolvedPinnerUsername || nativeCreator?.username || '',
    pinner,
    creator: pinner,
    native_creator: nativeCreator,
    domain_official_user: domainOfficialUser,
    board,
    is_missing: false,
    is_transient_error: false
  };
}
