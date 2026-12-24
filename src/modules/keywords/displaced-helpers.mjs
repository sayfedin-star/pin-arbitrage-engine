/**
 * src/modules/keywords/displaced-helpers.mjs
 *
 * Pure formatting, wire-sanitization, SERP vacuum scoring, and commercial/promoted ad
 * detection/extraction helpers (`< 300 LOC`).
 * Pure leaf imported within `src/modules/keywords/` and `src/modules/newborn/`.
 */

import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import {
  decodeHtmlEntities,
  extractImageSignature,
  isOrganicLinklessDomain,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeWireAnnotations
} from '../../domain/wire-sanitizer.mjs';

export { isCommercialOrAdPin };

const SPECIFIC_TOMBSTONE_STATUSES = new Set(['deleted_410', 'deleted_404', 'archived_404']);
const NUMERIC_SNOWFLAKE_ID_RE = /^\d{10,30}$/;
const PINTEREST_CT_HOST_RE = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|net|org|(?:co|com)\.[a-z]{2}|[a-z]{2})$/i;
const PINTEREST_CT_PATH_RE = /^\/ct(?:\/|$)/i;
const CT_REDIRECT_PARAM_KEYS = Object.freeze(['url', 'dest', 'destination', 'redirect', 'redirect_url', 'target', 'u']);
const PROMOTED_TRACKING_PARAM_RE = /^(?:utm_.*|epik|gclid|fbclid)$/i;

const isPinterestCtHost = (hostname) => PINTEREST_CT_HOST_RE.test(
  String(hostname || '').toLowerCase().replace(/\.+$/, '')
);

/**
 * Unwraps Pinterest `/ct/` click-tracking redirects to a clean merchant HTTP(S) URL
 * (or drops unresolvable `/ct/` redirects to `null`) and strips ad tracking query params
 * (`utm_*`, `epik`, `gclid`, `fbclid`, case-insensitive) while preserving merchant params.
 */
export function cleanPromotedDestinationUrl(rawUrl, depth = 0) {
  const safe = sanitizeDestinationUrl(toSafePrimitiveString(rawUrl).trim());
  if (!safe) return null;
  let parsed;
  try {
    parsed = new URL(safe);
  } catch (_) {
    return null;
  }
  if (isPinterestCtHost(parsed.hostname) && PINTEREST_CT_PATH_RE.test(parsed.pathname)) {
    if (depth >= 2) return null;
    const lowerParams = new Map();
    for (const [k, v] of parsed.searchParams.entries()) {
      const low = k.toLowerCase();
      if (!lowerParams.has(low) && v) lowerParams.set(low, v);
    }
    for (const key of CT_REDIRECT_PARAM_KEYS) {
      const candidate = lowerParams.get(key);
      if (!candidate) continue;
      const unwrapped = cleanPromotedDestinationUrl(candidate, depth + 1);
      if (unwrapped) {
        try {
          const uParsed = new URL(unwrapped);
          if (!isPinterestCtHost(uParsed.hostname)) return unwrapped;
        } catch (_) {}
      }
    }
    return null;
  }
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (PROMOTED_TRACKING_PARAM_RE.test(key)) parsed.searchParams.delete(key);
  }
  return sanitizeDestinationUrl(parsed.toString()) || null;
}

export function normalizeHostFromUrlOrDomain(rawDomain, destUrl, { maxLen = 0 } = {}) {
  for (const raw of [rawDomain, destUrl]) {
    const candidate = toSafePrimitiveString(raw).trim();
    if (!candidate) continue;
    const cleaned = candidate
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/?#:].*$/, '')
      .replace(/\.+$/, '')
      .replace(/^www\./, '')
      .trim();
    if (cleaned && !isOrganicLinklessDomain(cleaned)) {
      return maxLen > 0 ? cleaned.slice(0, maxLen) : cleaned;
    }
  }
  return null;
}

/**
 * Extracts a normalized Sponsored / Promoted ad record suitable for
 * `keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key)`.
 */
export function extractPromotedPinRecord(it, { slot = null, mode = 'auth' } = {}) {
  if (!it || typeof it !== 'object') return null;
  let numericPinId = null;
  for (const idCand of [it.id, it.pin_id, it.entityId, it.promoted_pin_id, it.ad_pin_id]) {
    const s = toSafePrimitiveString(idCand).trim();
    if (NUMERIC_SNOWFLAKE_ID_RE.test(s)) {
      numericPinId = s;
      break;
    }
  }
  const normalizedMode = toSafePrimitiveString(mode).trim().toLowerCase() === 'guest' ? 'guest' : 'auth';
  const rawImageUrl = toSafePrimitiveString(
    it.images?.orig?.url || it.images?.['736x']?.url || it.images?.['474x']?.url || it.image_url || it.imageUrl || ''
  ).trim();
  const imageUrl = rawImageUrl ? (sanitizeHttpUrl(rawImageUrl) || null) : null;
  const imageSignature = extractImageSignature(it, imageUrl || rawImageUrl);
  const slotNum = Number.isInteger(Number(slot)) && Number(slot) >= 1 ? Number(slot) : null;
  const adIdentityKey = numericPinId
    || (imageSignature ? `sig:${imageSignature}` : (slotNum ? `slot:${normalizedMode}:${slotNum}` : null));
  if (!adIdentityKey) return null;

  let destinationUrl = null;
  for (const rawCand of [it.ad_destination_url, it.link, it.destination_url]) {
    const trimmed = toSafePrimitiveString(rawCand).trim();
    if (!trimmed) continue;
    const cleaned = cleanPromotedDestinationUrl(trimmed);
    if (cleaned) {
      destinationUrl = cleaned;
      break;
    }
  }
  const rawDomain = toSafePrimitiveString(it.domain || '').trim() || null;
  const cleanDomain = normalizeHostFromUrlOrDomain(rawDomain, destinationUrl);
  const effectiveDomain = cleanDomain || (rawDomain && !isOrganicLinklessDomain(rawDomain) ? rawDomain : null);
  const advertiserName = decodeHtmlEntities(toSafePrimitiveString(
    it.advertiser_name || it.advertiserName || it.promoter?.full_name || it.pinner?.full_name || ''
  )).trim() || null;
  const promoterUsername = toSafePrimitiveString(
    it.promoter?.username || it.pinner?.username || ''
  ).replace(/^@+/, '').trim().toLowerCase() || null;
  const adMatchReason = toSafePrimitiveString(
    it.ad_match_reason || it.adMatchReason || (it.shopping_ad ? 'shopping_ad' : (it.is_promoted || it.isPromoted ? 'promoted' : 'sponsored'))
  ).trim().slice(0, 64) || 'promoted';
  const title = decodeHtmlEntities(toSafePrimitiveString(it.title || it.grid_title || '')).trim() || null;
  const rawColor = toSafePrimitiveString(it.dominant_color || it.dominantColor || '').trim();
  const dominantColor = /^#[0-9a-f]{3,8}$/i.test(rawColor) ? rawColor : '#888888';

  return {
    ad_identity_key: adIdentityKey.slice(0, 96),
    pin_id: numericPinId,
    image_signature: imageSignature,
    slot: slotNum,
    mode: normalizedMode,
    advertiser_name: advertiserName ? advertiserName.slice(0, 255) : null,
    promoter_username: promoterUsername ? promoterUsername.slice(0, 128) : null,
    ad_match_reason: adMatchReason,
    title,
    domain: effectiveDomain ? effectiveDomain.slice(0, 256) : null,
    clean_domain: cleanDomain ? cleanDomain.slice(0, 256) : null,
    destination_url: destinationUrl,
    image_url: imageUrl,
    dominant_color: dominantColor
  };
}

function parseMetaCandidate(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

export function resolveTombstonedStatus(pin) {
  if (!pin || typeof pin !== 'object') return 'archived_404';
  const meta = parseMetaCandidate(pin.metadata);
  for (const cand of [pin.deleted_status, meta?.deleted_status, pin.status, meta?.status]) {
    const norm = String(cand ?? '').trim().toLowerCase();
    if (norm && SPECIFIC_TOMBSTONE_STATUSES.has(norm)) return norm;
  }
  return 'archived_404';
}

export function sanitizeVisualAnnotationsWire(raw) {
  return Array.isArray(raw) ? sanitizeWireAnnotations(raw) : raw;
}

/**
 * Calculates continuous Decay- & Competition-Adjusted SERP Vacuum Opportunity Score (0..100).
 */
function computeVacuumOpportunityScore({
  lastKnownRank = 30,
  domainlessTop10Count = 0,
  saveCount = 0,
  medianTop10Saves = 100
} = {}) {
  const rank = Math.max(1, Number(lastKnownRank || 30));
  const rankScore = 55.0 * Math.exp(-0.045 * (rank - 1));
  const domainlessGapScore = Math.min(25, Number(domainlessTop10Count || 0) * 8);
  const savesRatio = Number(saveCount || 0) / Math.max(100, Number(medianTop10Saves || 100));
  const compScore = Math.min(20, Math.round(15.0 * savesRatio));
  return Math.min(100, Math.max(10, Math.round(rankScore + domainlessGapScore + compScore)));
}

/**
 * Slims heavy universal_master_pins.metadata JSONB (~2.4 KiB/pin) down to the exact
 * allowlist consumed by SERP Matrix, Cards, Intelligence, and Pin Row UIs.
 */
export function slimSerpPinMetadata(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {};
  const metaDecoded = isWireDecoded(rawMeta);
  const slim = {};
  const scalarKeys = [
    'pin_age_days', 'format', 'aspect_ratio', 'aspect_ratio_tier',
    'baseline_date',
    'is_deleted', 'deleted_status', 'deleted_at', 'status', 'raw_saves', 'is_idea_pin',
    'board_name', 'creation_method', 'method', 'created_at', 'created_at_pinterest'
  ];
  for (const k of scalarKeys) {
    if (rawMeta[k] !== undefined && rawMeta[k] !== null && rawMeta[k] !== '') {
      slim[k] = k === 'board_name' ? decodeWireTextOnce(rawMeta[k], metaDecoded) : rawMeta[k];
    }
  }
  if (rawMeta.pinner && typeof rawMeta.pinner === 'object') {
    const p = rawMeta.pinner;
    const pinnerDecoded = metaDecoded || isWireDecoded(p);
    const slimPinner = {};
    if (p.username) slimPinner.username = p.username;
    if (p.full_name) slimPinner.full_name = decodeWireTextOnce(p.full_name, pinnerDecoded);
    if (p.follower_count !== undefined && p.follower_count !== null) slimPinner.follower_count = p.follower_count;
    if (p.image_small_url) {
      const safeAvatar = sanitizeHttpUrl(toSafePrimitiveString(p.image_small_url));
      if (safeAvatar) slimPinner.image_small_url = safeAvatar;
    }
    if (Object.keys(slimPinner).length > 0) slim.pinner = markWireDecoded(slimPinner);
  }
  return markWireDecoded(slim);
}

/**
 * Formats and wire-sanitizes a single displaced SERP pin row in place, computing
 * vacuum opportunity score when absent.
 */
export function formatDisplacedPinRow(pin, { domainlessTop10Count = 0, medianTop10Saves = 500 } = {}) {
  const isDeleted = isPinTombstoned(pin);
  const deletedStatus = isDeleted ? resolveTombstonedStatus(pin) : null;
  pin.is_deleted = isDeleted;
  pin.deleted_status = deletedStatus;
  pin.save_count = toNullableNumber(pin.save_count ?? pin.current_saves);
  pin.repin_count = toNullableNumber(pin.repin_count ?? pin.current_repins);
  pin.comment_count = toNullableNumber(pin.comment_count ?? pin.current_comments);
  pin.share_count = toNullableNumber(pin.share_count ?? pin.current_shares);
  if (isDeleted) {
    pin.daily_save_velocity = null;
    pin.calculated_daily_velocity = null;
    pin.daily_repin_velocity = null;
    pin.delta_saves_24h = null;
    pin.delta_repins_24h = null;
    if ('gains_7d' in pin) pin.gains_7d = null;
  } else {
    const rawVel = pin.daily_save_velocity !== undefined ? pin.daily_save_velocity : pin.calculated_velocity;
    pin.daily_save_velocity = toNullableNumber(rawVel);
    if ('calculated_daily_velocity' in pin) pin.calculated_daily_velocity = toNullableNumber(pin.calculated_daily_velocity);
    if ('daily_repin_velocity' in pin) pin.daily_repin_velocity = toNullableNumber(pin.daily_repin_velocity);
    if ('delta_saves_24h' in pin) pin.delta_saves_24h = toNullableNumber(pin.delta_saves_24h);
    if ('delta_repins_24h' in pin) pin.delta_repins_24h = toNullableNumber(pin.delta_repins_24h);
  }
  if ('vacuum_opportunity_score' in pin) pin.vacuum_opportunity_score = toNullableNumber(pin.vacuum_opportunity_score);
  const parsePosRank = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 1 ? Number(v) : null);
  pin.guest_seen_count = Number(pin.guest_seen_count || 0);
  pin.last_known_rank = parsePosRank(pin.last_known_rank);
  pin.last_known_guest_rank = parsePosRank(pin.last_known_guest_rank);
  pin.displaced_origin = deriveDisplacedOrigin({ ...pin, is_displaced: true });
  pin.current_saves = pin.save_count;
  pin.current_repins = pin.repin_count;
  pin.current_comments = pin.comment_count;
  pin.current_shares = pin.share_count;
  pin.destination_url = sanitizeHttpUrl(toSafePrimitiveString(pin.destination_url));
  pin.image_url = sanitizeHttpUrl(toSafePrimitiveString(pin.image_url));
  if (Array.isArray(pin.annotations)) pin.annotations = sanitizeVisualAnnotationsWire(pin.annotations);
  if (pin.title != null) pin.title = decodeHtmlEntities(pin.title);
  if (pin.description != null) pin.description = decodeHtmlEntities(pin.description);
  if (pin.seo_alt_text != null) pin.seo_alt_text = decodeHtmlEntities(pin.seo_alt_text);
  const rawBoardName = pin.board_name || pin.metadata?.board_name || null;
  pin.board_name = rawBoardName != null ? decodeHtmlEntities(rawBoardName) : null;
  const rawMethod = toSafePrimitiveString(pin.creation_method || pin.metadata?.creation_method || pin.metadata?.method).trim();
  const trueIdea = isTrueIdeaPin(pin);
  const validVideo = hasValidVideoSignal(pin);
  pin.is_video = validVideo;
  pin.creation_method = (['idea_pin', 'story_pin'].includes(rawMethod.toLowerCase()) && !trueIdea)
    ? (validVideo ? 'video' : 'pinterest_platform')
    : (rawMethod || null);
  pin.created_at_pinterest = pin.created_at_pinterest || pin.metadata?.created_at_pinterest || pin.metadata?.created_at || null;
  pin.metadata = slimSerpPinMetadata(pin.metadata);
  if (isDeleted) {
    pin.metadata.is_deleted = true;
    pin.metadata.deleted_status = deletedStatus;
  }
  if (trueIdea) {
    pin.metadata.is_idea_pin = true;
  } else {
    delete pin.metadata.is_idea_pin;
    if (toSafePrimitiveString(pin.metadata.format).trim().toUpperCase() === 'IDEA PIN') {
      pin.metadata.format = resolveCanonicalPinFormat({ ...pin, is_video: validVideo, is_idea_pin: false });
    }
  }
  markWireDecoded(pin);

  if (!pin.vacuum_opportunity_score || pin.vacuum_opportunity_score === 0) {
    pin.vacuum_opportunity_score = computeVacuumOpportunityScore({
      lastKnownRank: pin.last_known_rank ?? pin.last_known_guest_rank ?? 30,
      domainlessTop10Count,
      saveCount: pin.save_count,
      medianTop10Saves
    });
  }
  return pin;
}
