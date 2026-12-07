/**
 * Pinterest Commercial & Sponsored Ad Pin Detector & Promoted Record Extractor
 * (`src/modules/keywords/ad-filter.mjs`)
 *
 * Layer-3 pure leaf within `src/modules/keywords/` (imports ONLY L0 domain normalizers/wire-sanitizer).
 * Prevents sponsored/shopping ad leakage into organic SERPs while extracting normalized
 * promoted ad records for `keyword_serp_promoted_pins`.
 */

import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import {
  decodeHtmlEntities,
  extractImageSignature,
  isOrganicLinklessDomain,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';

export { isCommercialOrAdPin };

const NUMERIC_SNOWFLAKE_ID_RE = /^\d{10,30}$/;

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
    it.images?.orig?.url ||
    it.images?.['736x']?.url ||
    it.images?.['474x']?.url ||
    it.image_url ||
    it.imageUrl ||
    ''
  ).trim();
  const imageUrl = rawImageUrl ? (sanitizeHttpUrl(rawImageUrl) || null) : null;
  const imageSignature = extractImageSignature(it, imageUrl || rawImageUrl);
  const slotNum = Number.isInteger(Number(slot)) && Number(slot) >= 1 ? Number(slot) : null;
  const adIdentityKey = numericPinId
    || (imageSignature ? `sig:${imageSignature}` : (slotNum ? `slot:${normalizedMode}:${slotNum}` : null));
  if (!adIdentityKey) return null;

  const rawDest = toSafePrimitiveString(it.ad_destination_url || it.link || it.destination_url || '').trim();
  const destinationUrl = rawDest ? (sanitizeDestinationUrl(rawDest) || null) : null;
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
